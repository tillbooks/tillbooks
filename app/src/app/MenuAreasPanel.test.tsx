/**
 * D260 point 5 (M2): "Menü und Bereiche", the book's areas beside the menu editor. Every area with its switch,
 * the pages it brings and what waits there; switching off an area with open items asks once; the Betriebsart
 * applies its D257 package with Rückgängig; without `manage_settings` all of it is locked behind one padlock.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BOOK_AREA_DEFS, DEFAULT_BOOK_AREAS, type BookArea } from '../../../src/core/settings/bookAreas.js';
import { CapabilitiesProvider } from '../lib/CapabilitiesProvider';
import { resetPrefsModuleForTests } from '../lib/prefs';
import { MenuAreasPanel, betriebsartOf } from './MenuAreasPanel';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from './rail-test-kit';

const WS = 'ws_a';

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

async function renderPanel(engine: FakePrefsEngine = fakePrefsEngine()) {
  // As the settings screen mounts it: inside main, under the Shell's capabilities.
  const view = renderWithRail(
    <CapabilitiesProvider>
      <MenuAreasPanel />
    </CapabilitiesProvider>,
    { engine, workspaceId: WS },
  );
  await settle();
  await settle();
  return view;
}

const areas = () => screen.getByRole('region', { name: 'Bereiche des Buchs' });
const rowOf = (area: BookArea) => areas().querySelector<HTMLElement>(`[data-area="${area}"].menu-areas-row`)!;
const settingWrites = (engine: FakePrefsEngine) => engine.calls.filter((c) => c.action === 'settings_set').map((c) => [c.input.key, c.input.value]);

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('betriebsartOf', () => {
  it('names the Betriebsart whose areas are exactly the ones on, or null', () => {
    expect(betriebsartOf(new Set<BookArea>(['kasse', 'mahnwesen', 'serien', 'kreditoren', 'korrespondenz']))).toBe('verein');
    expect(betriebsartOf(new Set<BookArea>(DEFAULT_BOOK_AREAS))).toBeNull();
  });
});

describe('Bereiche des Buchs', () => {
  it('lists every area with its switch, on as the book has it, beside the menu editor', async () => {
    await renderPanel();
    for (const def of BOOK_AREA_DEFS) {
      const sw = within(rowOf(def.id)).getByRole('switch', { name: def.label['de-CH'] });
      expect(sw).toHaveAttribute('aria-checked', String(DEFAULT_BOOK_AREAS.includes(def.id)));
    }
    expect(screen.getByRole('region', { name: 'Menü' })).toBeInTheDocument();
    // The pages an area brings, when their names differ from the area's.
    expect(rowOf('kreditoren').querySelector('.menu-areas-pages')?.textContent).toMatch(/,/);
    expect(rowOf('kasse').querySelector('.menu-areas-pages')).toBeNull();
  });

  it('shows what waits in an area, and switching it off asks once before it writes', async () => {
    const engine = fakePrefsEngine();
    engine.putRoutes([{ route: '/capture-inbox', count: 3 }]);
    await renderPanel(engine);
    expect(within(rowOf('kreditoren')).getByText('3 offen')).toBeInTheDocument();
    const sw = within(rowOf('kreditoren')).getByRole('switch', { name: 'Kreditoren' });
    await userEvent.click(sw);
    await settle();
    expect(settingWrites(engine)).toEqual([]);
    expect(document.querySelector('.rail-undo-toast')).toHaveTextContent('Kreditoren: 3 offen. Nochmals klicken schaltet aus.');
    await userEvent.click(sw);
    await settle();
    expect(settingWrites(engine)).toEqual([['areas.kreditoren', false]]);
    expect(document.querySelector('.rail-undo-toast')).toHaveTextContent('Bereich Kreditoren ausgeschaltet, für alle im Buch');
  });

  it('counts the open supplier bills of the book on Kreditoren (an open bill waits on no attention queue)', async () => {
    const engine = fakePrefsEngine();
    engine.putVendorBills([
      { id: 'vb_1', status: 'posted', openMinor: 12_000 },
      { id: 'vb_2', status: 'posted', openMinor: 4_550 },
      { id: 'vb_3', status: 'posted', openMinor: 0 },
      { id: 'vb_4', status: 'draft', openMinor: 9_900 },
    ]);
    // A capture-inbox item waits there too; the bill page's own queue is not counted on top of the bills.
    engine.putRoutes([
      { route: '/capture-inbox', count: 1 },
      { route: '/bills', count: 5 },
    ]);
    await renderPanel(engine);
    await settle();
    expect(within(rowOf('kreditoren')).getByText('3 offen')).toBeInTheDocument();
    const sw = within(rowOf('kreditoren')).getByRole('switch', { name: 'Kreditoren' });
    await userEvent.click(sw);
    await settle();
    expect(settingWrites(engine)).toEqual([]);
    expect(document.querySelector('.rail-undo-toast')).toHaveTextContent('Kreditoren: 3 offen. Nochmals klicken schaltet aus.');
  });

  it('an area with nothing waiting switches at once, with Rückgängig', async () => {
    const { engine } = await renderPanel();
    await userEvent.click(within(rowOf('lager')).getByRole('switch', { name: 'Lager' }));
    await settle();
    expect(settingWrites(engine)).toEqual([['areas.lager', true]]);
    expect(within(rowOf('lager')).getByRole('switch', { name: 'Lager' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await settle();
    expect(settingWrites(engine).at(-1)).toEqual(['areas.lager', false]);
  });

  it('the Betriebsart applies its package through config_apply, and Rückgängig restores the areas it changed', async () => {
    const engine = fakePrefsEngine();
    engine.enableBetriebsarten();
    await renderPanel(engine);
    const pick = screen.getByRole('combobox', { name: 'Betriebsart' });
    expect(pick).toHaveTextContent('Eigene Auswahl');
    await userEvent.click(pick);
    await userEvent.click(screen.getByRole('option', { name: 'Verein' }));
    await settle();
    await settle();
    expect(engine.calls.some((c) => c.action === 'config_apply')).toBe(true);
    expect(screen.getByRole('combobox', { name: 'Betriebsart' })).toHaveTextContent('Verein');
    expect(within(rowOf('offerten')).getByRole('switch', { name: 'Offerten' })).toHaveAttribute('aria-checked', 'false');
    expect(document.querySelector('.rail-undo-toast')).toHaveTextContent('Betriebsart Verein: 5 Bereiche');
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await settle();
    await settle();
    // Verein switched only Offerten off of the defaults: Rückgängig switches it back on.
    expect(settingWrites(engine)).toEqual([['areas.offerten', true]]);
  });

  it('reads the Betriebsart as a settings row: its name on the left, the own choice as a value, not a placeholder', async () => {
    await renderPanel();
    const row = areas().querySelector<HTMLElement>('.menu-areas-preset')!;
    expect(row).toHaveTextContent('Betriebsart');
    const pick = within(row).getByRole('combobox', { name: 'Betriebsart' });
    expect(pick).toHaveTextContent('Eigene Auswahl');
    expect(pick.querySelector('.select-value--placeholder')).toBeNull();
  });

  it('without manage_settings every switch and the Betriebsart are disabled under one padlock', async () => {
    const engine = fakePrefsEngine();
    engine.setCapabilities(['read_books']);
    await renderPanel(engine);
    for (const sw of within(areas()).getAllByRole('switch')) expect(sw).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Betriebsart' })).toBeDisabled();
    expect(within(areas()).getAllByLabelText('Nur wer Einstellungen verwalten darf')).toHaveLength(1);
  });
});

describe('Menü', () => {
  it('holds the editor list with Favoriten and Seite hinzufügen, and Zurücksetzen waits for a change', async () => {
    await renderPanel();
    const menu = screen.getByRole('region', { name: 'Menü' });
    const reset = within(menu).getByRole('button', { name: 'Zurücksetzen' });
    expect(reset).toBeDisabled();
    expect(reset).toHaveClass('rail-icon-btn');
    expect(within(menu).getByRole('button', { name: 'Favorit hinzufügen' })).toBeInTheDocument();
    expect(within(menu).getAllByRole('button', { name: 'Seite hinzufügen' }).length).toBeGreaterThan(3);
  });
});
