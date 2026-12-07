/**
 * D260 (owner's pick, 03.12.2026): the Einstellungen by topic (`settings.screen_model = replace`, the default). The
 * topics, the filter search with its counts and marked words, "Geändert", the row tools (copy link, group reset with
 * Rückgängig), the gear, the Menü topic, the deep link, the phone's drill-in and the states. The page is rendered
 * alone here, so its list stands on the page (the Shell puts it in the side column, `Shell.d260.test.tsx`).
 * SYNTHETIC BY CONSTRUCTION: the catalogue and the preferences below are invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { resetSettingsCatalogForTests, type SettingsAreaEntry } from '../../lib/settings-index';
import { allowConsole } from '../../test-console';
import { Settings } from './Settings';

const T = (en: string, de: string) => ({ en, 'de-CH': de });
const NO_KW = { en: [], 'de-CH': [] };
const AREAS: SettingsAreaEntry[] = [
  { id: 'bank', label: T('Bank', 'Bank'), icon: 'bank', keywords: NO_KW, pages: [], agentMayChange: false },
  { id: 'firma', label: T('Company', 'Firma'), icon: 'setup', keywords: NO_KW, pages: [{ id: 'setup', route: '/setup', label: T('Company profile', 'Firmenprofil'), keywords: NO_KW }], agentMayChange: false },
  { id: 'bereiche', label: T('Areas', 'Bereiche'), icon: 'setup', keywords: NO_KW, pages: [], agentMayChange: false },
];

function setting(key: string, section: string, label: [string, string], sub: [string, string], value: string, overridden = false) {
  return {
    key,
    value,
    default: 'propose_split',
    section,
    schema: { type: 'enum', values: ['propose_split', 'facts_only'] },
    overridden,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    label: T(label[1], label[0]),
    description: T('A description.', 'Eine Beschreibung.'),
    humanOnly: false,
    askFirst: false,
    answered: true,
    updatedAt: null,
    updatedBy: null,
    presentation: {
      subgroup: T(sub[1], sub[0]),
      label: T(label[1], label[0]),
      valueLabels: { propose_split: T('Split', 'Aufteilen'), facts_only: T('Facts only', 'Nur Fakten') },
      keywords: NO_KW,
    },
  };
}

function pref(key: string, area: { id: string; label: { en: string; 'de-CH': string } }, label: [string, string], value: string, fallback: string, schema: Record<string, unknown> = { type: 'enum', values: ['inline', 'right'] }) {
  return {
    key,
    value,
    default: fallback,
    isDefault: value === fallback,
    stale: false,
    scope: 'person',
    schema,
    area,
    label: T(label[1], label[0]),
    description: T('x', 'x'),
    valueLabels: null,
    updatedAt: null,
  };
}

const BANK_PAGE = { id: 'bank', label: T('Bank', 'Bank') };
const LOOK = { id: 'appearance', label: T('Appearance', 'Darstellung') };
const MENU = { id: 'nav', label: T('Menu', 'Menü') };

type Call = { action: string; input: Record<string, unknown> };

function engine(opts: { failList?: boolean; grouping?: string } = {}) {
  const rows = new Map(
    [
      setting('bank.fx_mode', 'bank', ['Kartenzahlungen in Fremdwährung', 'Card payments in a foreign currency'], ['Bankzeilen', 'Bank lines'], 'propose_split'),
      setting('bank.row_approve', 'bank', ['Das Häkchen auf einer Bankzeile', 'The tick on a bank line'], ['Bankzeilen', 'Bank lines'], 'facts_only', true),
      setting('firma.letterhead', 'firma', ['Briefkopf', 'Letterhead'], ['Auftritt', 'Look'], 'propose_split'),
    ].map((s) => [s.key, s]),
  );
  const calls: Call[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'settings_list') {
      if (opts.failList === true) return { status: 500, body: { ok: false, error: 'internal' } };
      return { status: 200, body: { ok: true, settings: [...rows.values()], unanswered: [], areas: AREAS } };
    }
    if (action === 'prefs_list') {
      return {
        status: 200,
        body: {
          ok: true,
          prefs: [
            pref('appearance.contrast', LOOK, ['Kontrast', 'Contrast'], 'inline', 'inline'),
            pref('bank.detail_position', BANK_PAGE, ['Wo die Details stehen', 'Where the details stand'], 'right', 'inline'),
            pref('nav.menu_layout', MENU, ['Anordnung des Menüs', 'Menu arrangement'], 'x', 'x', { type: 'json', root: 'object', maxBytes: 8192 }),
            ...(opts.grouping === undefined
              ? []
              : [pref('settings.grouping', { id: 'settings', label: T('Settings pages', 'Einstellungsseiten') }, ['Gliederung', 'Grouping'], opts.grouping, 'topics', { type: 'enum', values: ['topics', 'mine_and_workspace'] })]),
          ],
          areas: [],
        },
      };
    }
    if (action === 'settings_reset') {
      const row = rows.get(input.key as string)!;
      rows.set(row.key, { ...row, value: row.default, overridden: false });
      return { status: 200, body: { ok: true, key: row.key, value: row.default, previousValue: row.value, overridden: false, changed: true } };
    }
    if (action === 'settings_set') {
      const row = rows.get(input.key as string)!;
      rows.set(row.key, { ...row, value: input.value as string, overridden: true });
      return { status: 200, body: { ok: true, key: row.key, value: input.value, previousValue: row.value, overridden: true, changed: true } };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, calls };
}

let where = '';
function Where() {
  const l = useLocation();
  where = `${l.pathname}${l.search}`;
  return null;
}

function renderAt(path: string, t: Transport) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TillClientProvider client={new TillClient(t)}>
        <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: () => true }}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <PrefsProvider>
                <Settings />
                <Where />
              </PrefsProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </CapabilitiesContext.Provider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

const rowOf = (key: string) => document.querySelector(`.setting-row[data-key="${key}"]`) as HTMLElement | null;
const list = () => screen.findByRole('navigation', { name: 'Einstellungen' });

/** A phone (below 768px): jsdom has no matchMedia, so the page keeps the desktop layout without it. */
function phone() {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 767px'), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
});
afterEach(() => vi.unstubAllGlobals());

describe('D260: the Einstellungen by topic', () => {
  it('the list holds the ten topics; /settings shows Allgemein, a workspace area shows its topic', async () => {
    renderAt('/settings', engine().transport);
    const nav = await list();
    const names = within(nav).getAllByRole('link').map((a) => a.textContent);
    expect(names).toEqual([
      'Allgemein',
      'Menü und Bereiche',
      'Seiten',
      'Firma',
      'Buchhaltung und MWST',
      'Bank und Zahlungen',
      'Verkauf und Einkauf',
      'Belege und Formulare',
      'Agent und Automatik',
      'Zugriff und Daten',
    ]);
    expect(within(nav).getByRole('link', { name: 'Allgemein' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Allgemein');
    await waitFor(() => expect(rowOf('appearance.contrast')).not.toBeNull());
  });

  it('an old area link (/settings/bank) opens its topic with the area\'s rows, one column', async () => {
    renderAt('/settings/bank', engine().transport);
    await waitFor(() => expect(rowOf('bank.fx_mode')).not.toBeNull());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Bank und Zahlungen');
    expect(document.querySelector('.setting-cols')).toHaveAttribute('data-layout', 'one_column');
  });

  it('Seiten › Bank: the page\'s view preferences, each person row with the person sign', async () => {
    renderAt('/settings/seiten/bank', engine().transport);
    await waitFor(() => expect(rowOf('bank.detail_position')).not.toBeNull());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Seiten › Bank');
    expect(within(rowOf('bank.detail_position')!).getByRole('img', { name: 'nur für dich' })).toBeInTheDocument();
    const nav = await list();
    expect(within(nav).getByRole('link', { name: 'Bank' })).toHaveAttribute('aria-current', 'page');
  });

  it('the search narrows the list to the topics with a hit, each with its count, and the rows to the hits, words marked', async () => {
    const user = userEvent.setup();
    renderAt('/settings', engine().transport);
    await waitFor(() => expect(rowOf('appearance.contrast')).not.toBeNull());
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), 'Kartenzahlungen');
    const nav = await list();
    await waitFor(() => expect(within(nav).getAllByRole('link')).toHaveLength(1));
    expect(within(nav).getByRole('link')).toHaveTextContent('Bank und Zahlungen1');
    const results = screen.getByRole('region', { name: 'Treffer' });
    expect(within(results).getByRole('heading', { level: 2 })).toHaveTextContent('Bank und Zahlungen › Bankzeilen');
    expect(rowOf('bank.fx_mode')).not.toBeNull();
    expect(rowOf('bank.row_approve')).toBeNull();
    expect(rowOf('bank.fx_mode')!.querySelector('mark.settings-mark')).toHaveTextContent('Kartenzahlungen');
    // Fix round: the page title is "Suche" with the count in the head, and no topic stays lit while filtering.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Suche');
    expect(document.querySelector('.settings-hit-count')).toHaveTextContent('1 Treffer');
    expect(nav.querySelector('[aria-current]')).toBeNull();
    // Round 3: a resting pointer lights nothing while searching; moving it over the list gives the hover shade back.
    expect(nav).toHaveAttribute('data-resting');
    fireEvent.pointerMove(nav);
    expect(nav).not.toHaveAttribute('data-resting');
  });

  it('"Geändert" alone keeps only the rows that differ from their default; Escape clears the search', async () => {
    const user = userEvent.setup();
    renderAt('/settings', engine().transport);
    await waitFor(() => expect(rowOf('appearance.contrast')).not.toBeNull());
    await user.click(screen.getByRole('button', { name: 'Geändert' }));
    await waitFor(() => expect(rowOf('bank.row_approve')).not.toBeNull());
    expect(rowOf('bank.detail_position')).not.toBeNull();
    expect(rowOf('bank.fx_mode')).toBeNull();
    expect(rowOf('appearance.contrast')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Geändert');
    const field = screen.getByRole('searchbox', { name: 'Einstellung suchen' });
    await user.type(field, 'zzzz');
    // Nothing found says so in the list and on the page.
    await waitFor(() => expect(screen.getAllByText('Nichts gefunden')).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Im ganzen Studio suchen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Den Agenten fragen' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(field).toHaveValue('');
  });

  it('`/` and Cmd F focus the search', async () => {
    renderAt('/settings', engine().transport);
    await waitFor(() => expect(rowOf('appearance.contrast')).not.toBeNull());
    const field = screen.getByRole('searchbox', { name: 'Einstellung suchen' });
    fireEvent.keyDown(document.body, { key: '/' });
    expect(field).toHaveFocus();
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'f', metaKey: true });
    expect(field).toHaveFocus();
  });

  it('a row\'s copy tool puts its `?focus=` link on the clipboard', async () => {
    const user = userEvent.setup();
    renderAt('/settings/bank', engine().transport);
    await waitFor(() => expect(rowOf('bank.fx_mode')).not.toBeNull());
    await user.click(within(rowOf('bank.fx_mode')!).getByRole('button', { name: /Link kopieren/ }));
    expect(await navigator.clipboard.readText()).toBe(`${window.location.origin}/settings/bank?focus=bank.fx_mode`);
    expect(await screen.findByText('Link kopiert')).toBeInTheDocument();
  });

  it('a group\'s reset puts its changed rows back, and Rückgängig sets them again', async () => {
    const e = engine();
    const user = userEvent.setup();
    renderAt('/settings/bank', e.transport);
    await waitFor(() => expect(rowOf('bank.row_approve')).not.toBeNull());
    const group = rowOf('bank.row_approve')!.closest('.setting-group') as HTMLElement;
    await user.click(within(group).getByRole('button', { name: /Gruppe auf Standard/ }));
    await waitFor(() => expect(e.calls.some((c) => c.action === 'settings_reset' && c.input.key === 'bank.row_approve')).toBe(true));
    expect(e.calls.some((c) => c.action === 'settings_reset' && c.input.key === 'bank.fx_mode')).toBe(false);
    // The undo toast, found by its words: it carries role="status", but it is no loading state.
    const toast = (await screen.findByText(/Bankzeilen steht wieder auf Standard/)).closest('[role="status"]') as HTMLElement;
    expect(toast).not.toBeNull();
    await user.click(within(toast).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(e.calls.some((c) => c.action === 'settings_set' && c.input.key === 'bank.row_approve' && c.input.value === 'facts_only')).toBe(true));
  });

  it('the gear: Aufbau, Zeilen, Gliederung, Suche, Zeichen für deine, and all my settings back to default', async () => {
    const user = userEvent.setup();
    renderAt('/settings', engine().transport);
    await user.click(await screen.findByRole('button', { name: 'Ansicht anpassen' }));
    const panel = document.querySelector('.page-view__panel') as HTMLElement;
    for (const key of ['settings.screen_model', 'settings.layout', 'settings.grouping', 'settings.search_mode', 'settings.scope_mark']) {
      expect(panel.querySelector(`[data-pref="${key}"]`)).not.toBeNull();
    }
    expect(within(panel).getByRole('radio', { name: 'Ersetzt das Menü' })).toBeChecked();
    // Round 3: exactly one reset entry.
    expect(within(panel).queryByRole('button', { name: 'Zurück auf Standard' })).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Alle meine Einstellungen auf Standard' })).toBeInTheDocument();
    // Fix round: on the settings page itself the gear has no «Alle Einstellungen».
    expect(within(panel).queryByRole('link', { name: 'Alle Einstellungen' })).toBeNull();
  });

  it('one clear cross, inside the field, and no topic lit while searching', async () => {
    const user = userEvent.setup();
    renderAt('/settings', engine().transport);
    await waitFor(() => expect(rowOf('appearance.contrast')).not.toBeNull());
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), 'Briefkopf');
    const clears = await screen.findAllByRole('button', { name: 'Suche leeren' });
    expect(clears).toHaveLength(1);
    expect(clears[0]!.closest('.settings-nav-search .settings-nav-trail')).not.toBeNull();
    await user.click(clears[0]!);
    expect(screen.getByRole('searchbox', { name: 'Einstellung suchen' })).toHaveValue('');
  });

  it('settings_list failing on the FIRST load shows «Die Einstellungen liessen sich nicht laden» with Erneut versuchen', async () => {
    resetSettingsCatalogForTests();
    allowConsole(/missing translation for "errors\.internal"/);
    renderAt('/settings/bank', engine({ failList: true }).transport);
    expect(await screen.findByText('Die Einstellungen liessen sich nicht laden.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
    expect(rowOf('bank.fx_mode')).toBeNull();
  });

  it('Menü und Bereiche: the menu\'s view preferences under «Ansicht des Menüs», and no second door to the editor', async () => {
    renderAt('/settings/menue', engine().transport);
    await waitFor(() => expect(rowOf('nav.menu_layout')).not.toBeNull());
    expect(screen.getByRole('heading', { name: 'Ansicht des Menüs' })).toBeInTheDocument();
    // Round 3: the areas card and the editor are the menu editor here; no «Menü bearbeiten», no «Bearbeiten».
    expect(screen.queryByRole('button', { name: 'Menü bearbeiten' })).toBeNull();
    expect(within(rowOf('nav.menu_layout')!).queryByRole('button', { name: 'Bearbeiten' })).toBeNull();
  });

  it('`/settings?focus=<key>` opens the key\'s own topic', async () => {
    renderAt('/settings?focus=bank.fx_mode', engine().transport);
    await waitFor(() => expect(where).toBe('/settings/bank?focus=bank.fx_mode'));
    await waitFor(() => expect(rowOf('bank.fx_mode')).not.toBeNull());
  });

  it('an unknown topic is the not-found page; a failed read offers Erneut versuchen', async () => {
    const first = renderAt('/settings/nirgends', engine().transport);
    expect(await screen.findByRole('heading', { level: 1 })).not.toHaveTextContent('Allgemein');
    first.unmount();
    resetSettingsCatalogForTests();
    allowConsole(/missing translation for "errors\.internal"/);
    renderAt('/settings/bank', engine({ failList: true }).transport);
    expect(await screen.findByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('`settings.grouping = mine_and_workspace` keeps D216\'s split: Meine Einstellungen, then the areas', async () => {
    renderAt('/settings', engine({ grouping: 'mine_and_workspace' }).transport);
    const nav = await list();
    await waitFor(() => expect(within(nav).getAllByRole('link')[0]).toHaveTextContent('Meine Einstellungen'));
    expect(within(nav).getByRole('link', { name: 'Bank' })).toBeInTheDocument();
  });
});

describe('D260 on a phone: drill-in', () => {
  it('/settings is the list of topics; a topic is a page with «‹ Einstellungen»', async () => {
    phone();
    renderAt('/settings', engine().transport);
    const nav = await list();
    expect(within(nav).getByRole('link', { name: 'Firma' })).not.toHaveAttribute('aria-current');
    expect(rowOf('appearance.contrast')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Einstellungen');
  });

  it('a topic on a phone goes back to the list', async () => {
    phone();
    renderAt('/settings/firma', engine().transport);
    await waitFor(() => expect(rowOf('firma.letterhead')).not.toBeNull());
    expect(screen.getByRole('link', { name: /Einstellungen/ })).toHaveAttribute('href', '/settings');
    expect(screen.queryByRole('navigation', { name: 'Einstellungen' })).toBeNull();
  });

  it('a topic page on a phone has the same search, which filters to the hit rows grouped Topic › Group', async () => {
    const user = userEvent.setup();
    phone();
    renderAt('/settings/firma', engine().transport);
    await waitFor(() => expect(rowOf('firma.letterhead')).not.toBeNull());
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), 'Kartenzahlungen');
    const results = await screen.findByRole('region', { name: 'Treffer' });
    expect(within(results).getByRole('heading', { level: 2 })).toHaveTextContent('Bank und Zahlungen › Bankzeilen');
    expect(rowOf('bank.fx_mode')).not.toBeNull();
    expect(rowOf('firma.letterhead')).toBeNull();
  });

  it('the list of topics: searching shows the matching ROWS, not only the topics', async () => {
    const user = userEvent.setup();
    phone();
    renderAt('/settings', engine().transport);
    await list();
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), 'Briefkopf');
    await waitFor(() => expect(rowOf('firma.letterhead')).not.toBeNull());
    expect(screen.queryByRole('navigation', { name: 'Einstellungen' })).toBeNull();
  });
});
