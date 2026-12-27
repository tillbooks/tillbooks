/**
 * D211 layout B on the area page: the figures from a mocked `area_figures`, the compact row for the pages
 * without one (a failed or absent figure included, never a zero), the warn line, the loading placeholder,
 * the arrangement through `area.layout` (move, hide, size, reset) and `overview.area_figures = hidden`.
 *
 * Rendered inside the rail's real model (`renderWithRail`) against the fake preference engine, whose
 * transport answers `area_figures` from the canned bodies below. SYNTHETIC BY CONSTRUCTION: every figure
 * is invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { axe } from 'jest-axe';

import type { RestResponse, Transport } from '../../lib/client';
import { resetPrefsModuleForTests, type PrefValue } from '../../lib/prefs';
import { resetNavPrefsForTests } from '../../app/nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine, showEveryArea } from '../../app/rail-test-kit';
import { hang, watchReads } from '../../test-transport';
import { GroupOverview } from './GroupOverview';

const WS = 'ws_a';

/** Invented figures per area, in the engine's answer shape. */
const FIGURES: Record<string, Record<string, unknown>> = {
  purchasing: {
    ok: true,
    area: 'purchasing',
    asOf: '2026-11-18',
    figures: [
      { navId: 'bills', value: { kind: 'money', minor: 894000, currency: 'CHF' }, sub: { code: 'overdue', minor: 310000, currency: 'CHF', tone: 'warn' } },
      { navId: 'capture-inbox', value: { kind: 'count', n: 6 }, sub: { code: 'to_review' } },
      { navId: 'creditor-payments', value: { kind: 'count', n: 4 }, sub: { code: 'payable' } },
    ],
    failed: [],
  },
  accounting: {
    ok: true,
    area: 'accounting',
    asOf: '2026-11-18',
    figures: [
      { navId: 'journal', value: { kind: 'count', n: 3 }, sub: { code: 'flagged', tone: 'warn' } },
      { navId: 'mwst', value: { kind: 'money', minor: 123440, currency: 'CHF' }, sub: { code: 'unfiled', period: '2026-10', tone: 'warn' } },
      { navId: 'reports', value: { kind: 'money', minor: 4200000, currency: 'CHF' }, sub: { code: 'since_jan' } },
    ],
    // The period locks refused: Perioden shows no figure and joins the compact row (never a zero).
    failed: [{ navId: 'periods', code: 'source_failed' }],
  },
};

function figuresEngine(prefs: Record<string, PrefValue> = {}): FakePrefsEngine & { areaCalls: string[] } {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put(WS, key, value);
  // D257: "Alle Bereiche" now means the book shows every area too (the person's scope alone hides only more).
  if (prefs['nav.menu_scope'] === 'all') showEveryArea(engine, WS);
  const areaCalls: string[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    if (action === 'area_figures') {
      const area = String(input.area);
      areaCalls.push(area);
      const body = FIGURES[area] ?? { ok: true, area, asOf: '2026-11-18', figures: [], failed: [] };
      return { status: 200, body: body as RestResponse['body'] };
    }
    return engine.transport(action, input);
  };
  return { ...engine, transport, areaCalls };
}

function renderArea(path: string, engine: FakePrefsEngine) {
  return renderWithRail(
    <Routes>
      <Route path="area/:groupId" element={<GroupOverview />} />
    </Routes>,
    { path, workspaceId: WS, engine },
  );
}

const cornerOf = (id: string): HTMLElement => slotOf(id).querySelector<HTMLElement>('.wsp-corner__grip')!;

const tileOf = (href: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`.group-tile[href="${href}"]`);
  if (el === null) throw new Error(`no tile for ${href}`);
  return el;
};
const slotOf = (navId: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-slot="${navId}"]`);
  if (el === null) throw new Error(`no slot for ${navId}`);
  return el;
};
const largeRow = (): HTMLElement => document.querySelector<HTMLElement>('.group-overview-grid--large')!;
const smallRow = (): HTMLElement => document.querySelector<HTMLElement>('.group-overview-grid--small')!;

/** Let the preference store's read and a write in flight land inside act. */
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('D211: the key figure of each page, figures first', () => {
  it('shows the figures of area_figures on large tiles: the value tabular, the line an icon, a number and its word, the sentence in the name', async () => {
    const engine = figuresEngine();
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/bills')).toHaveTextContent("8'940.00"));
    expect(engine.areaCalls).toContain('purchasing');
    const large = within(largeRow());
    expect(large.getAllByRole('link')).toHaveLength(3);
    const bills = tileOf('/bills');
    expect(bills).toHaveClass('group-tile--large');
    expect(bills.querySelector('.area-tile-figure.t-money')).toHaveTextContent("CHF 8'940.00");
    // The line: a warn glyph and the amount on the tile, "überfällig" on hover and in the accessible name.
    const line = bills.querySelector('.area-tile-sub') as HTMLElement;
    expect(line).toHaveClass('is-warn');
    expect(line.querySelector('svg')).not.toBeNull();
    expect(line.querySelector('.area-tile-sub__face')).toHaveTextContent("CHF 3'100.00");
    expect(line.querySelector('.area-tile-sub__face')).toHaveTextContent('überfällig');
    expect(within(bills).getByRole('tooltip', { hidden: true })).toHaveTextContent("CHF 3'100.00 überfällig");
    expect(line.querySelector('.visually-hidden')).toHaveTextContent("CHF 3'100.00 überfällig");
    // A line without a number is one or two words beside its icon; the count is the figure.
    const capture = tileOf('/capture-inbox');
    expect(capture.querySelector('.area-tile-figure')).toHaveTextContent('6');
    expect(capture.querySelector('.area-tile-sub')).toHaveTextContent('zu prüfen');
    expect(capture.querySelector('.area-tile-sub')).not.toHaveClass('is-warn');
    // Nothing waits in a compact row when every page has its figure.
    expect(document.querySelector('.group-overview-grid--small')).toBeNull();
  });

  it.each(['2026-Q3', '2026-H1', '2026-M07', '2025-Y'])('the MWST tile opens exactly the period its figure stands for: %s', async (period) => {
    const engine = figuresEngine();
    const transport: Transport = async (action, input) =>
      action === 'area_figures'
        ? { status: 200, body: { ok: true, area: 'accounting', asOf: '2026-12-23', figures: [{ navId: 'mwst', value: { kind: 'money', minor: 40500, currency: 'CHF' }, sub: { code: 'unfiled', period, tone: 'warn' } }], failed: [] } as RestResponse['body'] }
        : engine.transport(action, input);
    renderArea('/area/accounting', { ...engine, transport });
    await waitFor(() => expect(tileOf(`/mwst?period=${period}`)).toHaveTextContent('405.00'));
  });

  it('a refused MWST return has no sum: the tile names the period, and opens it', async () => {
    const engine = figuresEngine();
    const transport: Transport = async (action, input) =>
      action === 'area_figures'
        ? { status: 200, body: { ok: true, area: 'accounting', asOf: '2026-12-23', figures: [{ navId: 'mwst', value: { kind: 'period', period: '2026-Q3' }, sub: { code: 'unfiled', tone: 'warn' } }], failed: [] } as RestResponse['body'] }
        : engine.transport(action, input);
    renderArea('/area/accounting', { ...engine, transport });
    await waitFor(() => expect(tileOf('/mwst?period=2026-Q3').querySelector('.area-tile-figure')).toHaveTextContent('Q3/2026'));
  });

  it('says when the figures could not be read, and reads them again on the press', async () => {
    const engine = figuresEngine();
    let answers = false;
    const transport: Transport = async (action, input) =>
      action === 'area_figures' && !answers ? { status: 500, body: { ok: false, error: 'unexpected_error' } as RestResponse['body'] } : engine.transport(action, input);
    renderArea('/area/purchasing', { ...engine, transport });
    const alert = await screen.findByRole('alert');
    answers = true;
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a role that may not read the figures sees the tiles and no error', async () => {
    const engine = figuresEngine();
    let reads = 0;
    const transport: Transport = async (action, input) => {
      if (action !== 'area_figures') return engine.transport(action, input);
      reads += 1;
      return { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_reports' } as RestResponse['body'] };
    };
    renderArea('/area/purchasing', { ...engine, transport });
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    // Settled: no tile holds room for a figure any more, and no banner of either kind took its place.
    await waitFor(() => expect(document.querySelector('.group-overview [aria-busy="true"]')).toBeNull());
    await waitFor(() => expect(smallRow().querySelectorAll('.group-tile').length).toBeGreaterThan(0));
    expect(document.querySelector('[data-context="read"]')).toBeNull();
    expect(screen.queryByText(/kein Recht|Kein Zugriff|Dafür brauchst du/)).toBeNull();
  });

  it('puts a page with a failed or absent figure in the compact row, without a zero', async () => {
    const engine = figuresEngine();
    renderArea('/area/accounting', engine);
    await waitFor(() => expect(tileOf('/mwst')).toHaveTextContent("1'234.40"));
    const large = [...largeRow().querySelectorAll('.group-tile')].map((a) => a.getAttribute('href'));
    expect(large).toEqual(['/journal', '/mwst', '/reports']);
    // Abschluss failed and Konten has no figure: both are one-line tiles with icon and name only.
    for (const href of ['/abschluss', '/accounts']) {
      const tile = tileOf(href);
      expect(smallRow()).toContainElement(tile);
      expect(tile).toHaveClass('group-tile--small');
      expect(tile.querySelector('.group-tile-body')).toBeNull();
      expect(tile).not.toHaveTextContent(/\d/);
    }
    // The MWST line warns in the warn ink with the period it names; the accent is never spent here.
    const mwstLine = tileOf('/mwst').querySelector('.area-tile-sub') as HTMLElement;
    expect(mwstLine).toHaveClass('is-warn');
    expect(mwstLine).toHaveTextContent('10.2026');
    expect(document.querySelector('.group-overview .btn--accent')).toBeNull();
  });

  it('LOADING: holds the room of each figure it waits for, so nothing moves when the answer lands', async () => {
    const engine = fakePrefsEngine();
    const transport = watchReads(hang('area_figures', engine.transport));
    renderArea('/area/purchasing', { ...engine, transport });
    await transport.started('area_figures');
    // The pages that can carry a figure stand as large tiles at once, each with a quiet placeholder.
    for (const href of ['/bills', '/capture-inbox', '/creditor-payments']) {
      const tile = tileOf(href);
      expect(tile).toHaveClass('group-tile--large');
      expect(tile).toHaveAttribute('aria-busy', 'true');
      expect(tile.querySelector('.group-tile-placeholder')).toHaveAttribute('aria-hidden', 'true');
      expect(tile.querySelector('.area-tile-figure')).toBeNull();
    }
  });

  it('reads again when the window regains focus, and shows the new figure', async () => {
    const engine = figuresEngine();
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/capture-inbox').querySelector('.area-tile-figure')).toHaveTextContent('6'));
    const calls = engine.areaCalls.length;
    const answer = FIGURES.purchasing as { figures: { navId: string; value: unknown }[] };
    const capture = answer.figures[1]!;
    const before = capture.value;
    capture.value = { kind: 'count', n: 7 };
    try {
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(engine.areaCalls.length).toBe(calls + 1));
      await waitFor(() => expect(tileOf('/capture-inbox').querySelector('.area-tile-figure')).toHaveTextContent('7'));
    } finally {
      capture.value = before;
    }
  });

  it('with overview.area_figures = hidden, reads no figure and shows every page as a plain tile', async () => {
    const engine = figuresEngine({ 'overview.area_figures': 'hidden' });
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(smallRow()).toHaveClass('is-plain'));
    await settle();
    expect(engine.areaCalls).toEqual([]);
    expect(document.querySelector('.group-overview-grid--large')).toBeNull();
    expect(within(smallRow()).getAllByRole('link')).toHaveLength(3);
    expect(document.querySelector('.area-tile-figure')).toBeNull();
  });

  it('reads the figures of a nested parent for its own section (Lager under Stammdaten)', async () => {
    FIGURES['lager-group'] = {
      ok: true,
      area: 'lager-group',
      asOf: '2026-11-18',
      figures: [{ navId: 'inventory-alerts', value: { kind: 'count', n: 5 }, sub: { code: 'critical', n: 2, tone: 'warn' } }],
      failed: [],
    };
    try {
      const engine = figuresEngine({ 'nav.menu_scope': 'all' });
      renderArea('/area/master-data', engine);
      await waitFor(() => expect(tileOf('/inventory-alerts')).toHaveClass('group-tile--large'));
      expect(engine.areaCalls).toEqual(expect.arrayContaining(['master-data', 'lager-group']));
      // The Stammdaten registers carry no figure: their own section is one compact row under its name.
      expect(screen.getByRole('list', { name: 'Stammdaten' })).toContainElement(tileOf('/contacts'));
      // The large tile can render a tick before its figure line does, so wait for the line itself
      // (under gate load the synchronous read found null).
      await waitFor(() => expect(tileOf('/inventory-alerts').querySelector('.area-tile-sub')).toHaveClass('is-warn'));
      const line = tileOf('/inventory-alerts').querySelector('.area-tile-sub') as HTMLElement;
      expect(line.querySelector('.visually-hidden')).toHaveTextContent('2 kritisch');
    } finally {
      delete FIGURES['lager-group'];
    }
  });

  it('has no axe violations with the figures shown', async () => {
    const engine = figuresEngine();
    const { container } = renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/bills')).toHaveTextContent("8'940.00"));
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('D211: arranged like the Übersicht, per person and per area', () => {
  it('moves, hides, sizes and resets through area.layout, and puts the reset back on Rückgängig', async () => {
    const engine = figuresEngine();
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/bills')).toHaveTextContent("8'940.00"));
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    expect(screen.getByRole('button', { name: 'Fertig' })).toHaveAttribute('aria-pressed', 'true');

    // Move Kreditoren one place back with the item's Mehr menu (the non-dragging move, WCAG 2.5.7).
    await userEvent.click(within(slotOf('bills')).getByRole('button', { name: /^Mehr zu / }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Nach hinten' }));
    await waitFor(() =>
      expect(engine.get(WS, 'area.layout')).toEqual({
        purchasing: [
          { id: 'capture-inbox', on: true },
          { id: 'bills', on: true },
          { id: 'creditor-payments', on: true },
        ],
      }),
    );
    expect([...largeRow().querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot'))).toEqual(['capture-inbox', 'bills', 'creditor-payments']);

    // Hide Kreditorenzahlungen: it stays as a ghost while arranging, to bring back.
    await userEvent.click(within(slotOf('creditor-payments')).getByRole('button', { name: 'Ausblenden' }));
    await waitFor(() => expect(slotOf('creditor-payments')).toHaveClass('is-ghost'));
    expect((engine.get(WS, 'area.layout') as { purchasing: { id: string; on: boolean }[] }).purchasing[2]).toEqual({ id: 'creditor-payments', on: false });

    // The corner makes the Belegeingang small: it joins the compact row, and the corner keeps the focus.
    act(() => cornerOf('capture-inbox').focus());
    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() => expect(smallRow()).toContainElement(slotOf('capture-inbox')));
    expect((engine.get(WS, 'area.layout') as { purchasing: { id: string; size?: string }[] }).purchasing[0]).toEqual({ id: 'capture-inbox', on: true, size: 'small' });
    await waitFor(() => expect(document.activeElement).toBe(cornerOf('capture-inbox')));

    // Fertig: the hidden page leaves the page, the menu keeps it.
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(document.querySelector('[data-slot="creditor-payments"]')).toBeNull();
    expect(document.querySelector('.surface-header-count')).toBeNull(); // D276: no tile count in the title

    // Zurücksetzen (in the Mehr of the edit mode) returns to the menu order, and Rückgängig puts it back.
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    await userEvent.click(screen.getByRole('button', { name: /^Mehr zu Einkauf/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(engine.get(WS, 'area.layout')).toEqual({}));
    expect([...largeRow().querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot'))).toEqual(['bills', 'capture-inbox', 'creditor-payments']);
    // Owner, 24.12.2026: no line announces it; the way back stands beside Zurücksetzen.
    expect(document.querySelector('.action-feedback')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Mehr zu Einkauf/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rückgängig' }));
    await waitFor(() => expect(engine.get(WS, 'area.layout')).toHaveProperty('purchasing'));
  });

  it('arranged before the preferences were read: the other areas and the stored order of this one stay', async () => {
    const engine = figuresEngine({
      'area.layout': {
        sales: [{ id: 'quotes', on: false }],
        purchasing: [{ id: 'capture-inbox', on: true }, { id: 'bills', on: true, size: 'large' }, { id: 'creditor-payments', on: true }],
      },
    });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { transport } = engine;
    engine.transport = async (action, input) => {
      if (action === 'prefs_list') await gate;
      return transport(action, input);
    };
    renderArea('/area/purchasing', engine);
    await userEvent.click(await screen.findByRole('button', { name: 'Anpassen' }));
    await userEvent.click(within(slotOf('creditor-payments')).getByRole('button', { name: 'Ausblenden' }));
    open();
    await waitFor(() =>
      expect(engine.get(WS, 'area.layout')).toEqual({
        sales: [{ id: 'quotes', on: false }],
        purchasing: [{ id: 'capture-inbox', on: true }, { id: 'bills', on: true, size: 'large' }, { id: 'creditor-payments', on: false }],
      }),
    );
  });

  it('two steps with the arrow before the preferences were read are two steps', async () => {
    const engine = figuresEngine({ 'area.layout': { sales: [{ id: 'quotes', on: false }] } });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { transport } = engine;
    engine.transport = async (action, input) => {
      if (action === 'prefs_list') await gate;
      return transport(action, input);
    };
    renderArea('/area/purchasing', engine);
    await userEvent.click(await screen.findByRole('button', { name: 'Anpassen' }));
    const ids = () => [...document.querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot'));
    const first = ids()[0]!;
    for (const place of [1, 2]) {
      act(() => slotOf(first).querySelector<HTMLElement>('button')!.focus());
      await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}');
      expect(ids().indexOf(first)).toBe(place);
    }
    open();
    await waitFor(() => expect(engine.get(WS, 'area.layout')).toMatchObject({ sales: [{ id: 'quotes', on: false }], purchasing: [{}, {}, { id: first }] }));
  });

  it('moves a tile with Alt and an arrow key while arranging, and leaves another area untouched', async () => {
    const engine = figuresEngine({ 'area.layout': { sales: [{ id: 'quotes', on: false }] } });
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/bills')).toHaveTextContent("8'940.00"));
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    const hide = within(slotOf('creditor-payments')).getByRole('button', { name: 'Ausblenden' });
    act(() => hide.focus());
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() =>
      expect(engine.get(WS, 'area.layout')).toEqual({
        sales: [{ id: 'quotes', on: false }],
        purchasing: [
          { id: 'bills', on: true },
          { id: 'creditor-payments', on: true },
          { id: 'capture-inbox', on: true },
        ],
      }),
    );
    // The control that moved it keeps the focus.
    await waitFor(() => expect(document.activeElement).toBe(within(slotOf('creditor-payments')).getByRole('button', { name: 'Ausblenden' })));
  });

  it('shows a page the person made large without a figure as a large tile with its icon and name', async () => {
    const engine = figuresEngine({ 'area.layout': { accounting: [{ id: 'accounts', on: true, size: 'large' }] } });
    renderArea('/area/accounting', engine);
    await waitFor(() => expect(tileOf('/mwst')).toHaveTextContent("1'234.40"));
    const accounts = tileOf('/accounts');
    expect(largeRow()).toContainElement(accounts);
    expect(accounts).toHaveClass('group-tile--large');
    expect(accounts.querySelector('.group-tile-icon svg')).not.toBeNull();
    expect(accounts.querySelector('.area-tile-figure')).toBeNull();
    // Its stored place leads; the rest follow in the menu order.
    expect(largeRow().querySelector('[data-slot]')).toHaveAttribute('data-slot', 'accounts');
  });

  it('owner, 24.12.2026: the corner sizes a tile without a mode, and the pulled width is stored beside the rest', async () => {
    const engine = figuresEngine({ 'area.layout': { sales: [{ id: 'quotes', on: false }] } });
    renderArea('/area/purchasing', engine);
    await waitFor(() => expect(tileOf('/bills')).toHaveTextContent("8'940.00"));
    expect(screen.queryByRole('button', { name: 'Fertig' })).toBeNull();
    act(() => cornerOf('bills').focus());
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() =>
      expect(engine.get(WS, 'area.layout')).toEqual({
        sales: [{ id: 'quotes', on: false }],
        purchasing: [{ id: 'bills', on: true, c: 6 }, { id: 'capture-inbox', on: true }, { id: 'creditor-payments', on: true }],
      }),
    );
    expect(slotOf('bills').style.gridColumn).toContain('span 6');
    // It still follows its figure, so it stays large; the corner puts no notice on the page.
    expect(largeRow()).toContainElement(slotOf('bills'));
    expect(document.querySelector('.action-feedback')).toBeNull();
  });

  it('a page without a figure has nothing more to show, so its corner takes a width only', async () => {
    const engine = figuresEngine();
    renderArea('/area/accounting', engine);
    await waitFor(() => expect(tileOf('/mwst')).toHaveTextContent("1'234.40"));
    act(() => cornerOf('accounts').focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(engine.get(WS, 'area.layout')).toBeUndefined();
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect((engine.get(WS, 'area.layout') as { accounting: { id: string }[] }).accounting.find((s) => s.id === 'accounts')).toEqual({ id: 'accounts', on: true, c: 6 }));
    expect(smallRow()).toContainElement(slotOf('accounts'));
  });
});
