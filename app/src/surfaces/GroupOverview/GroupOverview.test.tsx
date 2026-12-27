/**
 * The area overview (D201, menu pick A): one page of tiles per menu group and nested parent, a live
 * search on top, and every tile hands the page it opens the way back (the SurfaceHeader back slot).
 *
 * Rendered inside the rail's real model (`renderWithRail`), so the overview reads the same personal
 * tree the rail does. SYNTHETIC BY CONSTRUCTION: no data beyond the shipped navigation model.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { axe } from 'jest-axe';

import { resetPrefsModuleForTests } from '../../lib/prefs';
import { resetNavPrefsForTests } from '../../app/nav-prefs';
import { fakePrefsEngine, renderWithRail, showEveryArea } from '../../app/rail-test-kit';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { GroupOverview } from './GroupOverview';

/** D210, D257: the book's default areas and the compact menu leaves Lager, Anlagen and Projekte out of the rail (and so out of the tiles). */
async function renderAllAreas(path: string, assetsPlace?: string) {
  const engine = fakePrefsEngine();
  engine.put('ws_a', 'nav.menu_scope', 'all');
  showEveryArea(engine, 'ws_a');
  if (assetsPlace !== undefined) engine.putSetting('ws_a', 'assets.menu_place', assetsPlace);
  const view = renderWithRail(
    <Routes>
      <Route path="area/:groupId" element={<GroupOverview />} />
    </Routes>,
    { path, workspaceId: 'ws_a', engine },
  );
  await waitFor(() => expect(document.querySelectorAll('.group-tile').length).toBeGreaterThan(0));
  return view;
}

function renderArea(path: string) {
  return renderWithRail(
    <Routes>
      <Route path="area/:groupId" element={<GroupOverview />} />
      <Route path="accounts" element={<SurfaceHeader title="Konten" />} />
      <Route path="inventory" element={<SurfaceHeader title="Bestand" />} />
    </Routes>,
    { path, workspaceId: null },
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('GroupOverview: the tiles of one menu area (D201)', () => {
  it('shows every compact page of a group as a tile (D210: Lager and Anlagen are scope all)', () => {
    renderArea('/area/master-data');
    expect(screen.getByRole('heading', { level: 1, name: 'Stammdaten' })).toBeInTheDocument();
    const own = screen.getByRole('list', { name: 'Stammdaten' });
    expect(within(own).getByRole('link', { name: 'Kontakte' })).toHaveAttribute('href', '/contacts');
    expect(within(own).getAllByRole('link')).toHaveLength(5);
    expect(screen.queryByRole('list', { name: 'Lager' })).toBeNull();
    // D276 (owner 16.12.2026: the menu's numbers must align): the title carries no tile count; «Bank 5» beside the
    // menu's «Bank 6» counted tiles, not what waits.
    expect(document.querySelector('.surface-header-count')).toBeNull();
    // Every tile carries its page icon; no helper sentence sits on a tile.
    for (const tile of document.querySelectorAll('.group-tile')) {
      expect(tile.querySelector('.group-tile-icon svg')).not.toBeNull();
      expect(tile.querySelectorAll('.group-tile-name')).toHaveLength(1);
    }
  });

  it('shows the parents’ pages under their own names once the menu scope is all', async () => {
    await renderAllAreas('/area/master-data');
    const own = screen.getByRole('list', { name: 'Stammdaten' });
    expect(within(own).getByRole('link', { name: 'Kontakte' })).toBeInTheDocument();
    // The nested parents follow as their own sections, a heading and their tiles.
    expect(screen.getByRole('heading', { level: 2, name: 'Lager' })).toBeInTheDocument();
    const lager = screen.getByRole('list', { name: 'Lager' });
    expect(within(lager).getAllByRole('link')).toHaveLength(11);
    // assets-3 (owner, 22.12.2026): Anlagen stands under Buchhaltung.
    expect(within(own).queryByRole('link', { name: 'Anlagen' })).toBeNull();
    // D276: the title carries no count of tiles (the menu's figures count what waits, not pages).
    expect(document.querySelector('.surface-header-count')).toBeNull();
  });

  it('shows Anlagen under Buchhaltung, or under Stammdaten where the book keeps it there', async () => {
    const first = await renderAllAreas('/area/accounting');
    expect(within(screen.getByRole('list', { name: 'Buchhaltung' })).getByRole('link', { name: 'Anlagen' })).toHaveAttribute('href', '/assets');
    first.unmount();
    await renderAllAreas('/area/master-data', 'master_data');
    expect(await within(screen.getByRole('list', { name: 'Stammdaten' })).findByRole('link', { name: 'Anlagen' })).toHaveAttribute('href', '/assets');
  });

  it('serves a nested parent too, with its own pages only', () => {
    renderArea('/area/lager-group');
    expect(screen.getByRole('heading', { level: 1, name: 'Lager' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /./ }).filter((a) => a.classList.contains('group-tile'))).toHaveLength(11);
  });

  it('filters the tiles as you type, accent-tolerant, with a filtered-empty state and the way back', async () => {
    renderArea('/area/accounting');
    await userEvent.click(screen.getByRole('button', { name: 'In Buchhaltung suchen' }));
    const search = screen.getByRole('searchbox');
    await userEvent.type(search, 'jour');
    const tiles = [...document.querySelectorAll('.group-tile')].map((a) => a.textContent);
    expect(tiles.length).toBeGreaterThan(0);
    for (const name of tiles) expect(name?.toLowerCase()).toContain('jour');
    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(document.querySelectorAll('.group-tile')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(document.querySelectorAll('.group-tile').length).toBeGreaterThan(5);
  });

  it('overview-3: the search is the magnifier in the head, `/` opens it in the same row, Escape on an empty field closes it', async () => {
    renderArea('/area/accounting');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(document.querySelector('.filter-bar')).toBeNull();
    const actions = document.querySelector<HTMLElement>('.surface-header-actions')!;
    expect(within(actions).getByRole('button', { name: 'In Buchhaltung suchen' })).toBeInTheDocument();
    await userEvent.keyboard('/');
    expect(within(actions).getByRole('searchbox', { name: 'In Buchhaltung suchen' })).toHaveFocus();
    expect(screen.getByRole('searchbox')).toHaveValue('');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('searchbox')).toBeNull();
    await waitFor(() => expect(within(actions).getByRole('button', { name: 'In Buchhaltung suchen' })).toHaveFocus());
  });

  it('overview-3: one rule sets the columns of every tile grid', () => {
    const css = readFileSync(join(process.cwd(), 'src/surfaces/GroupOverview/GroupOverview.css'), 'utf8');
    const rules = [...css.matchAll(/([^{}]*)\{[^{}]*grid-template-columns:[^{}]*\}/g)].map((m) => m[1]!.replace(/\/\*[\s\S]*?\*\//g, '').trim());
    expect(rules.filter((r) => r.includes('group-overview-grid'))).toEqual(['.group-overview-grid']);
  });

  it('hands the page a tile opens the way back to this overview (the SurfaceHeader back slot)', async () => {
    renderArea('/area/accounting');
    await userEvent.click(screen.getByRole('link', { name: 'Konten' }));
    expect(screen.getByTestId('loc')).toHaveTextContent('/accounts');
    const back = screen.getByRole('link', { name: 'Zurück zu Buchhaltung' });
    expect(back).toHaveAttribute('href', '/area/accounting');
    await userEvent.click(back);
    expect(screen.getByRole('heading', { level: 1, name: 'Buchhaltung' })).toBeInTheDocument();
  });

  it('shows the not-found detour for an area that does not exist', () => {
    renderArea('/area/nowhere');
    expect(screen.getByRole('heading', { name: 'Diese Adresse gibt es nicht.', level: 2 })).toBeInTheDocument();
  });

  it('shows a short state on a tile when the caller knows one cheaply', () => {
    renderWithRail(<GroupOverview areaId="bank" states={{ 'bank-inbox': '11 offen' }} />, { workspaceId: null });
    const inbox = document.querySelector('.group-tile[href="/bank"]') as HTMLElement;
    expect(within(inbox).getByText('11 offen')).toBeInTheDocument();
    // Only the page the caller named carries a state.
    expect(document.querySelectorAll('.group-tile-state')).toHaveLength(1);
  });

  it('has no axe violations', async () => {
    const { container } = renderArea('/area/sales');
    expect(await axe(container)).toHaveNoViolations();
  });
});
