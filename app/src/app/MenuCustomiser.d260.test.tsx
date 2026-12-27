/**
 * D260 point 5 (M1): EDITING THE MENU from the rail. The pencil in the menu head (`nav.edit_entry`), the rows of
 * a switched-off area dimmed with their switch (`nav.editor_off_areas`), the padlock without `manage_settings`,
 * "Seite hinzufügen" per group and "Favorit hinzufügen", the favourite entry in each page's Mehr, and the undo
 * toast every change shows. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { CATALOG, type Messages } from '../i18n';
import { resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import { FavouritesRail } from './FavouritesRail';
import { MenuEditHeadButton, MenuSection } from './NavTree';
import { surfaceByNavId } from './nav';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from './rail-test-kit';

const WS = 'ws_a';
const RAIL = (
  <nav aria-label="Hauptnavigation">
    <MenuEditHeadButton />
    <FavouritesRail />
    <MenuSection />
  </nav>
);

/** A page's de-CH label, through the merged catalogue the rail renders from. */
function label(navId: string): string {
  let node: unknown = CATALOG['de-CH'] as Messages;
  for (const part of surfaceByNavId(navId)!.labelKey.split('.')) node = (node as Record<string, unknown>)[part];
  return node as string;
}

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

async function renderRail(engine: FakePrefsEngine = fakePrefsEngine()) {
  const view = renderWithRail(RAIL, { path: '/overview', engine, workspaceId: WS });
  await settle();
  return view;
}

const editor = () => screen.getByRole('region', { name: 'Menü anpassen' });

async function openEditor() {
  await userEvent.click(screen.getByRole('button', { name: 'Menü bearbeiten' }));
  await settle();
  return editor();
}

/** The "Seite hinzufügen" card, portalled below its row. */
const addCard = () => document.querySelector<HTMLElement>('.rail-edit-add-pop')!;

const storedLayout = (engine: FakePrefsEngine) => engine.get(WS, 'nav.menu_layout') as { hidden?: string[]; containers?: Record<string, string[]> } | undefined;
const settingWrites = (engine: FakePrefsEngine) => engine.calls.filter((c) => c.action === 'settings_set').map((c) => [c.input.key, c.input.value]);

async function undo() {
  await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('the pencil (nav.edit_entry)', () => {
  it('sits in the menu head by default and opens the editor in place', async () => {
    await renderRail();
    const pencil = screen.getByRole('button', { name: 'Menü bearbeiten' });
    expect(pencil).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(pencil);
    expect(editor()).toBeInTheDocument();
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByRole('button', { name: 'Menü bearbeiten' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('with view_menu the head carries no pencil', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'nav.edit_entry', 'view_menu');
    await renderRail(engine);
    expect(screen.queryByRole('button', { name: 'Menü bearbeiten' })).toBeNull();
  });
});

describe('the editor head and its Favoriten (fix round)', () => {
  it('names itself, carries Zurücksetzen as a quiet icon and Fertig outlined, and explains nothing in a sentence', async () => {
    await renderRail();
    const region = await openEditor();
    expect(within(region).getByRole('heading', { name: 'Menü bearbeiten' })).toBeInTheDocument();
    const reset = within(region).getByRole('button', { name: 'Zurücksetzen' });
    expect(reset).toHaveClass('rail-icon-btn');
    expect(reset).toBeDisabled();
    const done = within(region).getByRole('button', { name: 'Fertig' });
    expect(done).toHaveClass('btn--secondary');
    expect(done).not.toHaveClass('btn--primary');
    expect(region.querySelector('.rail-edit-hint')).toBeNull();
    expect(within(region).queryByText(/Ohne Häkchen/)).toBeNull();
  });

  it('lists the favourites once, with Favorit hinzufügen under them', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'nav.favourites', [{ navId: 'journal' }] as unknown as PrefValue);
    await renderRail(engine);
    const region = await openEditor();
    expect(within(region).getAllByText('Favoriten')).toHaveLength(1);
    const favourites = region.querySelector<HTMLElement>('.rail-edit-list--favourites')!;
    const rows = [...favourites.children].map((li) => li.getAttribute('data-edit-key') ?? li.getAttribute('data-add-for'));
    expect(rows).toEqual(['fav:journal', 'favourites']);
    expect(within(favourites).getByRole('button', { name: `Favorit ${label('journal')} verschieben` })).toBeInTheDocument();
  });

  it('opens the page search as a card over the page, wider than the rail, with its search field focused', async () => {
    await renderRail();
    const region = await openEditor();
    const add = region.querySelector<HTMLElement>('[data-add-for="sales"]')!;
    await userEvent.click(within(add).getByRole('button', { name: 'Seite hinzufügen' }));
    const card = addCard();
    expect(region.contains(card)).toBe(false);
    expect(card.style.width).toBe('380px');
    expect(card.style.position).toBe('fixed');
    expect(within(card).getByRole('combobox', { name: 'Seite suchen' })).toHaveFocus();
    expect(within(card).getByRole('combobox', { name: 'Seite suchen' })).toHaveClass('field');
    // Escape closes the card, not the editor.
    await userEvent.keyboard('{Escape}');
    expect(document.querySelector('.rail-edit-add-pop')).toBeNull();
    expect(editor()).toBeInTheDocument();
  });
});

describe('switched-off areas (nav.editor_off_areas)', () => {
  it('dim: the rows of an off area show dimmed, with the switch that turns the area on, and no checkbox', async () => {
    await renderRail();
    const region = await openEditor();
    expect(region.querySelector('[data-off-area]')).not.toBeNull();
    const switches = within(region).getAllByRole('switch', { name: 'Bereich «Pipeline» einschalten' });
    expect(switches.length).toBeGreaterThan(0);
    for (const s of switches) expect(s).toHaveAttribute('aria-checked', 'false');
    expect(within(region).queryByRole('checkbox', { name: `${label('deals')} im Menü zeigen` })).toBeNull();
    expect([...region.querySelectorAll('.rail-edit-label')].some((el) => el.textContent === label('deals'))).toBe(true);
  });

  it('names the area at the first dimmed row of each run, and the switch says which area it turns on', async () => {
    await renderRail();
    const region = await openEditor();
    // Projekte und Zeit: projects, time (one run in the Projekte group) carry one name. A row that reads as its
    // area ("Pipeline", "Personal") carries none; Prognose, Pipeline's other page, does.
    const names = [...region.querySelectorAll('.rail-edit-area-name')].map((el) => el.textContent);
    expect(names.filter((n) => n === 'Projekte und Zeit')).toHaveLength(1);
    expect(region.querySelector('[data-edit-key="deals"] .rail-edit-area-name')).toBeNull();
    expect(region.querySelector('[data-edit-key="personal"] .rail-edit-area-name')).toBeNull();
    expect(region.querySelector('[data-edit-key="forecast"] .rail-edit-area-name')).toHaveTextContent('Pipeline');
    const first = region.querySelector<HTMLElement>('[data-edit-key="projects"]')!;
    const second = region.querySelector<HTMLElement>('[data-edit-key="time"]')!;
    expect(first.querySelector('.rail-edit-area-name')).toHaveTextContent('Projekte und Zeit');
    expect(second.querySelector('.rail-edit-area-name')).toBeNull();
    expect(within(second).getByRole('switch', { name: 'Bereich «Projekte und Zeit» einschalten' })).toBeInTheDocument();
  });

  it('hidden: the rows of an off area stay out of the editor', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'nav.editor_off_areas', 'hidden');
    await renderRail(engine);
    const region = await openEditor();
    expect(within(region).queryByRole('switch', { name: 'Bereich «Pipeline» einschalten' })).toBeNull();
    expect(within(region).queryByText(label('deals'))).toBeNull();
    expect(region.querySelector('[data-off-area]')).toBeNull();
  });

  it('the switch turns the area on for the book, the toast says so, and Rückgängig turns it off again', async () => {
    const { engine } = await renderRail();
    const region = await openEditor();
    await userEvent.click(within(region).getAllByRole('switch', { name: 'Bereich «Pipeline» einschalten' })[0]!);
    await settle();
    expect(settingWrites(engine)).toEqual([['areas.pipeline', true]]);
    expect(screen.getByText('Bereich Pipeline eingeschaltet, für alle im Buch')).toBeInTheDocument();
    // The area's pages are ordinary rows now.
    expect(within(editor()).getByRole('checkbox', { name: `${label('deals')} im Menü zeigen` })).toBeChecked();
    await undo();
    expect(settingWrites(engine)).toEqual([
      ['areas.pipeline', true],
      ['areas.pipeline', false],
    ]);
  });

  it('without manage_settings the switch is disabled and a padlock names the cause', async () => {
    const engine = fakePrefsEngine();
    engine.setCapabilities(['read_books', 'deals.read']);
    await renderRail(engine);
    const region = await openEditor();
    const sw = within(region).getAllByRole('switch', { name: 'Bereich «Pipeline» einschalten' })[0]!;
    expect(sw).toBeDisabled();
    expect(within(region).getAllByLabelText('Nur wer Einstellungen verwalten darf').length).toBeGreaterThan(0);
    await userEvent.click(sw);
    expect(settingWrites(engine)).toEqual([]);
  });
});

describe('the way back in the editor (owner, 24.12.2026: a stored view says nothing)', () => {
  it('hiding a page says nothing on the page; the same checkbox shows it again', async () => {
    const { engine } = await renderRail();
    const region = await openEditor();
    await userEvent.click(within(region).getByRole('checkbox', { name: `${label('journal')} im Menü zeigen` }));
    await settle();
    expect(storedLayout(engine)?.hidden).toEqual(['journal']);
    expect(document.querySelector('.rail-undo-toast')).toBeNull();
    await userEvent.click(within(region).getByRole('checkbox', { name: `${label('journal')} im Menü zeigen` }));
    await settle();
    expect(storedLayout(engine)?.hidden ?? []).toEqual([]);
    expect(document.querySelector('.rail-undo-toast')).toBeNull();
  });

  it('Zurücksetzen resets through prefs_reset, and Rückgängig writes the earlier layout back', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'nav.menu_layout', { hidden: ['group:sales'] } as unknown as PrefValue);
    await renderRail(engine);
    const region = await openEditor();
    await userEvent.click(within(region).getByRole('button', { name: 'Zurücksetzen' }));
    await settle();
    expect(engine.calls.at(-1)).toEqual({ action: 'prefs_reset', input: { workspaceId: WS, key: 'nav.menu_layout' } });
    expect(document.querySelector('.rail-undo-toast')).toBeNull();
    await undo();
    expect(storedLayout(engine)?.hidden).toEqual(['group:sales']);
    expect(within(editor()).getByRole('button', { name: 'Zurücksetzen' })).toBeEnabled();
  });
});

describe('Seite hinzufügen and Favorit hinzufügen', () => {
  it('each group ends with Seite hinzufügen; picking a hidden page shows it again in its group', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'nav.menu_layout', { hidden: ['journal'] } as unknown as PrefValue);
    await renderRail(engine);
    const region = await openEditor();
    const add = region.querySelector<HTMLElement>('[data-add-for="accounting"]')!;
    await userEvent.click(within(add).getByRole('button', { name: 'Seite hinzufügen' }));
    const search = within(addCard()).getByRole('combobox', { name: 'Seite suchen' });
    expect(search).toHaveFocus();
    await userEvent.type(search, label('journal'));
    const option = within(addCard()).getByRole('option', { name: new RegExp(`^${label('journal')}`) });
    expect(option).toHaveTextContent('ausgeblendet');
    await userEvent.click(option);
    await settle();
    expect(storedLayout(engine)?.hidden ?? []).not.toContain('journal');
    expect(document.querySelector('.rail-undo-toast')).toBeNull();
  });

  it('picking a page of an off area switches the area on and adds the page', async () => {
    const { engine } = await renderRail();
    const region = await openEditor();
    const add = region.querySelector<HTMLElement>('[data-add-for="accounting"]')!;
    await userEvent.click(within(add).getByRole('button', { name: 'Seite hinzufügen' }));
    await userEvent.type(within(addCard()).getByRole('combobox', { name: 'Seite suchen' }), label('deals'));
    const option = within(addCard()).getByRole('option', { name: new RegExp(`^${label('deals')}`) });
    expect(option).toHaveTextContent('schaltet Pipeline ein');
    await userEvent.click(option);
    await settle();
    expect(settingWrites(engine)).toEqual([['areas.pipeline', true]]);
    expect(storedLayout(engine)?.containers?.accounting).toContain('deals');
  });

  it('Favorit hinzufügen pins a page with no menu row', async () => {
    const { engine } = await renderRail();
    const region = await openEditor();
    const add = region.querySelector<HTMLElement>('[data-add-for="favourites"]')!;
    await userEvent.click(within(add).getByRole('button', { name: 'Favorit hinzufügen' }));
    await userEvent.type(within(addCard()).getByRole('combobox', { name: 'Seite suchen' }), label('vat'));
    const option = within(addCard()).getByRole('option', { name: new RegExp(`^${label('vat')}`) });
    expect(option).toHaveTextContent('heute ohne Menüzeile');
    await userEvent.click(option);
    await settle();
    expect(engine.get(WS, 'nav.favourites')).toEqual([{ navId: 'vat' }]);
    expect(document.querySelector('.rail-undo-toast')).toBeNull();
  });

  it("a page's Mehr pins and unpins it", async () => {
    const { engine } = await renderRail();
    const region = await openEditor();
    await userEvent.click(within(region).getByRole('button', { name: `${label('journal')} verschieben` }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Zu den Favoriten' }));
    await settle();
    expect(engine.get(WS, 'nav.favourites')).toEqual([{ navId: 'journal' }]);
    await userEvent.click(within(editor()).getByRole('button', { name: `${label('journal')} verschieben` }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Aus den Favoriten' }));
    await settle();
    expect(engine.get(WS, 'nav.favourites')).toEqual([]);
  });
});

describe('a hidden page lends its count to its group', () => {
  it('what waits on a hidden page shows on its group row', async () => {
    const engine = fakePrefsEngine();
    engine.putRoutes([{ route: surfaceByNavId('journal')!.path, count: 2 }]);
    engine.put(WS, 'nav.menu_layout', { hidden: ['journal'] } as unknown as PrefValue);
    await renderRail(engine);
    await settle();
    const group = within(screen.getByRole('tree'))
      .getAllByRole('treeitem')
      .find((el) => el.classList.contains('rail-group-row') && el.textContent?.includes('Buchhaltung'));
    expect(group?.querySelector('.rail-count--group')).toHaveTextContent('2');
  });
});
