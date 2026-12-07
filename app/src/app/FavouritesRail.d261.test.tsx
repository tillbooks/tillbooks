/**
 * D261 (owner, 04.12.2026; the 03.12 UI pass, menu pick A "Ruhig"): `nav.favourite_hover = calm`, the default.
 * Under the pointer only the row tints: no grip, no unpin star, the icon stays; the trailing marks sit in a slot at
 * least one control wide and ONE Mehr takes that slot; a short hold lifts the row for the drag. A menu row pins
 * through its own Mehr ("Zu Favoriten"). The favourites sit flush with the menu under every `nav.group_cue`.
 * The D178 hover stays the value `grip` (FavouritesRail.test.tsx pins it). SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';

import css from '../styles/global.css?raw';
import { resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import { FavouritesRail, HOLD_MS } from './FavouritesRail';
import { MenuSection } from './NavTree';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from './rail-test-kit';

const WS = 'ws_a';
const RAIL = (
  <nav aria-label="Hauptnavigation">
    <FavouritesRail />
    <MenuSection />
  </nav>
);

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

function engineWith(prefs: Record<string, unknown> = {}): FakePrefsEngine {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries({ 'nav.favourites': [{ navId: 'overview' }, { navId: 'tasks' }, { navId: 'journal' }], ...prefs })) {
    engine.put(WS, key, value as PrefValue);
  }
  return engine;
}

async function renderRail(engine = engineWith(), path = '/attention') {
  const view = renderWithRail(RAIL, { path, engine, workspaceId: WS });
  await settle();
  return { ...view, engine };
}

const lane = () => screen.getByRole('region', { name: 'Favoriten' });
const rows = () => within(lane()).getAllByRole('listitem');
const titles = () => rows().map((li) => within(li).getByRole('link').querySelector('.rail-label')?.textContent);
const more = (name: string) => within(lane()).getByRole('button', { name: `${name}: verschieben, umbenennen oder entfernen` });

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('D261 calm, the default', () => {
  it('draws no grip and no unpin star: one Mehr per favourite is its only control', async () => {
    await renderRail();
    expect(lane().querySelector('.rail-fav-list')).toHaveAttribute('data-fav-hover', 'calm');
    expect(lane().querySelector('.rail-fav-grip')).toBeNull();
    expect(lane().querySelector('.rail-fav-btn--unpin')).toBeNull();
    for (const row of rows()) {
      const controls = within(row).getAllByRole('button');
      expect(controls).toHaveLength(1);
      expect(controls[0]).toHaveAttribute('aria-haspopup', 'menu');
    }
  });

  it('keeps the trailing marks in one slot that Mehr takes, so the label never gives up width', async () => {
    await renderRail();
    for (const row of rows()) {
      const link = within(row).getByRole('link');
      const slot = link.querySelector(':scope > .rail-fav-slot');
      expect(slot).not.toBeNull();
      // The label comes right before the slot: nothing else trails it.
      expect(slot?.previousElementSibling).toHaveClass('rail-label');
    }
  });

  it('Mehr holds Nach oben, Nach unten, Umbenennen and Aus Favoriten entfernen, which unpins', async () => {
    const { engine } = await renderRail();
    await userEvent.click(more('Aufgaben'));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Nach oben', 'Nach unten', 'Umbenennen', 'Aus Favoriten entfernen']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Aus Favoriten entfernen' }));
    expect(titles()).toEqual(['Übersicht', 'Journal']);
    await settle();
    expect(engine.get(WS, 'nav.favourites')).toEqual([{ navId: 'overview' }, { navId: 'journal' }]);
  });

  it('a click on the row still opens the page (the drag waits for a hold)', async () => {
    await renderRail();
    await userEvent.click(within(lane()).getByRole('link', { name: 'Journal' }));
    expect(screen.getByTestId('loc')).toHaveTextContent('/journal');
    expect(HOLD_MS).toBeGreaterThanOrEqual(250);
  });

  it('keeps the keyboard reorder: Alt+ArrowUp moves the focused favourite', async () => {
    await renderRail();
    act(() => within(lane()).getByRole('link', { name: 'Journal' }).focus());
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(titles()).toEqual(['Übersicht', 'Journal', 'Aufgaben']);
  });

  it('a menu row pins through its Mehr, and a pinned page offers Aus Favoriten entfernen there', async () => {
    const { engine } = await renderRail(engineWith({ 'nav.favourites': [{ navId: 'overview' }] }));
    const tree = screen.getByRole('tree');
    await userEvent.click(within(tree).getByRole('button', { name: 'Mehr zu Pendenzen' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Zu Favoriten' }));
    expect(titles()).toEqual(['Übersicht', 'Pendenzen']);
    await settle();
    expect(engine.get(WS, 'nav.favourites')).toEqual([{ navId: 'overview' }, { navId: 'attention' }]);
    await userEvent.click(within(tree).getByRole('button', { name: 'Mehr zu Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Aus Favoriten entfernen' }));
    expect(titles()).toEqual(['Pendenzen']);
  });

  it('`grip` brings back the D178 hover: the grip and the unpin star', async () => {
    await renderRail(engineWith({ 'nav.favourite_hover': 'grip' }));
    expect(lane().querySelector('.rail-fav-list')).toHaveAttribute('data-fav-hover', 'grip');
    expect(lane().querySelector('.rail-fav-grip')).not.toBeNull();
    expect(lane().querySelector('.rail-fav-btn--unpin')).not.toBeNull();
    expect(lane().querySelector('.rail-fav-slot')).toBeNull();
  });

  it('has no axe violations', async () => {
    const { container } = await renderRail();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('D261: the favourites sit flush with the menu (03.12 diagnosis G1)', () => {
  it('no rule gives the favourites list the open-group cue (indent or line)', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).not.toMatch(/\.rail-favourites\[data-group-cue[^{]*\.rail-fav-list\s*\{/);
  });

  it('the calm hover never widens the link padding and never hides the icon', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    // The D178 padding and icon swap answer only to the grip look (or the editor).
    for (const m of rules.matchAll(/([^{}]*)\{[^}]*padding-right:\s*calc\(2 \* 24px/g)) {
      expect(m[1]).toContain("[data-fav-hover='grip']");
    }
    for (const m of rules.matchAll(/([^{}]*\.rail-fav-link > \.rail-icon[^{}]*)\{\s*opacity:\s*0/g)) {
      expect(m[1].split(',').every((sel) => sel.includes("[data-fav-hover='grip']") || sel.includes('[data-customising]'))).toBe(true);
    }
  });
});
