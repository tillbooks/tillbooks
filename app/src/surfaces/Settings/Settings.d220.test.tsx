/**
 * D220 (owner's pick B of «Einstellungen-Optionen», 22.11.2026): the settings dock beside the menu. The docked
 * column holds the title, the search (as wide as the column), Meine Einstellungen with its pages and the areas; the
 * header holds the page's gear; a search marks the person's own groups. `settings.screen_model = areas_left` keeps the
 * D202/D216 page. SYNTHETIC BY CONSTRUCTION: the catalogue and the preferences below are invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { resetSettingsCatalogForTests, type SettingsAreaEntry } from '../../lib/settings-index';
import { Settings } from './Settings';

const T = (en: string, de: string) => ({ en, 'de-CH': de });
const NO_KW = { en: [], 'de-CH': [] };
const AREAS: SettingsAreaEntry[] = [
  { id: 'bank', label: T('Bank', 'Bank'), icon: 'setup', keywords: NO_KW, pages: [], agentMayChange: false },
  { id: 'firma', label: T('Company', 'Firma'), icon: 'setup', keywords: NO_KW, pages: [], agentMayChange: false },
];
const FX = {
  key: 'bank.fx_mode',
  value: 'propose_split',
  default: 'propose_split',
  section: 'bank',
  schema: { type: 'enum', values: ['propose_split', 'facts_only'] },
  overridden: false,
  owningCapability: 'manage_settings',
  dialCapability: 'customize',
  label: T('Card payments in a foreign currency', 'Kartenzahlungen in Fremdwährung'),
  description: T('A description.', 'Eine Beschreibung.'),
  humanOnly: false,
  askFirst: false,
  answered: true,
  updatedAt: null,
  updatedBy: null,
  presentation: {
    subgroup: T('Bank lines', 'Bankzeilen'),
    label: T('Card payments in a foreign currency', 'Kartenzahlungen in Fremdwährung'),
    valueLabels: { propose_split: T('Split', 'Aufteilen'), facts_only: T('Facts only', 'Nur Fakten') },
    keywords: NO_KW,
  },
};

const SETTINGS_AREA = { id: 'settings', label: T('Settings pages', 'Einstellungsseiten') };
const BANK_PREFS = { id: 'bank', label: T('Bank', 'Bank') };
function pref(key: string, area: { id: string; label: { en: string; 'de-CH': string } }, label: [string, string], values: string[], value: string, fallback: string) {
  return {
    key,
    value,
    default: fallback,
    isDefault: value === fallback,
    stale: false,
    scope: 'person',
    schema: { type: 'enum', values },
    area,
    label: T(label[1], label[0]),
    description: T('x', 'x'),
    valueLabels: null,
    updatedAt: null,
  };
}

function transport(model: 'docked' | 'areas_left', mark: 'icon' | 'word' | 'off' = 'icon'): Transport {
  return async (action): Promise<RestResponse> => {
    if (action === 'settings_list') return { status: 200, body: { ok: true, settings: [FX], unanswered: [], areas: AREAS } };
    if (action === 'prefs_list') {
      return {
        status: 200,
        body: {
          ok: true,
          prefs: [
            pref('settings.screen_model', SETTINGS_AREA, ['Wo die Bereiche stehen', 'Where the areas stand'], ['docked', 'areas_left'], model, 'docked'),
            pref('settings.scope_mark', SETTINGS_AREA, ['Zeichen für deine eigenen', 'Mark for your own settings'], ['icon', 'word', 'off'], mark, 'icon'),
            pref('bank.detail_position', BANK_PREFS, ['Wo die Details stehen', 'Where the details stand'], ['inline', 'right'], 'inline', 'inline'),
          ],
          areas: [],
        },
      };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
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
              </PrefsProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </CapabilitiesContext.Provider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
});

describe('D220: the Einstellungen docked beside the menu (pick B)', () => {
  it('the docked column holds the title, the search and the areas; the header holds the gear, not the search', async () => {
    renderAt('/settings/bank', transport('docked'));
    const dock = await screen.findByRole('navigation', { name: 'Bereiche' });
    await waitFor(() => expect(dock).toHaveClass('settings-rail--docked'));
    expect(dock.querySelector('.settings-dock-title')).toHaveTextContent('Einstellungen');
    expect(within(dock).getByRole('searchbox', { name: 'Einstellung suchen' })).toBeInTheDocument();
    expect(within(dock).getAllByRole('link').map((a) => a.textContent)).toEqual(['Meine Einstellungen', 'Bank', 'Firma']);
    const header = document.querySelector('.settings-main .surface-header') as HTMLElement;
    expect(within(header).queryByRole('searchbox')).toBeNull();
    expect(within(header).getByRole('button', { name: 'Ansicht anpassen' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Bank');
  });

  it('Meine Einstellungen lists its pages under it; a page clashing with an area is "Seite Bank"; a page filters the rows', async () => {
    renderAt('/my-settings?area=bank', transport('docked'));
    const dock = await screen.findByRole('navigation', { name: 'Bereiche' });
    const sub = await within(dock).findByRole('link', { name: 'Seite Bank' });
    expect(sub).toHaveAttribute('aria-current', 'page');
    expect(within(dock).getByRole('link', { name: 'Einstellungsseiten' })).toHaveAttribute('href', '/my-settings?area=settings');
    // Mine is the open entry, its page the current one.
    expect(within(dock).getByRole('link', { name: 'Meine Einstellungen' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Meine Einstellungen › Seite Bank');
    await waitFor(() => expect(document.querySelector('[data-key="bank.detail_position"]')).not.toBeNull());
    expect(document.querySelector('[data-key="settings.scope_mark"]')).toBeNull();
  });

  it('the gear holds the page\'s view choices, «Zurück auf Standard» and the way to all of them', async () => {
    const user = userEvent.setup();
    renderAt('/settings/bank', transport('docked'));
    // D260: `replace` is the registry default, so the page shows D220's dock once the person's choice has loaded.
    await waitFor(() => expect(document.querySelector('.settings-rail--docked')).not.toBeNull());
    await user.click(await screen.findByRole('button', { name: 'Ansicht anpassen' }));
    const panel = document.querySelector('.page-view__panel') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.querySelector('[data-pref="settings.screen_model"]')).toHaveTextContent('Aufbau');
    expect(within(panel).getByRole('radio', { name: 'Neben dem Menü' })).toBeChecked();
    expect(within(panel).getByRole('button', { name: 'Zurück auf Standard' })).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'Alle Einstellungen' })).toHaveAttribute('href', '/my-settings?area=settings');
  });

  it('a search marks the group of the person\'s own settings with the person sign (`settings.scope_mark = icon`)', async () => {
    const user = userEvent.setup();
    renderAt('/settings/bank', transport('docked'));
    await user.type(await screen.findByRole('searchbox', { name: 'Einstellung suchen' }), 'Details');
    const results = await screen.findByRole('region', { name: 'Treffer' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Treffer für «Details»');
    const mark = await within(results).findByLabelText('Meine Einstellungen: nur für dich');
    expect(mark.closest('h2')).toHaveTextContent('Bank');
  });

  it('`settings.scope_mark = word` names the group in words, without the sign', async () => {
    const user = userEvent.setup();
    renderAt('/settings/bank', transport('docked', 'word'));
    await user.type(await screen.findByRole('searchbox', { name: 'Einstellung suchen' }), 'Details');
    const results = await screen.findByRole('region', { name: 'Treffer' });
    expect(await within(results).findByRole('heading', { name: 'Meine Einstellungen · Bank' })).toBeInTheDocument();
    expect(within(results).queryByLabelText('Meine Einstellungen: nur für dich')).toBeNull();
  });

  it('`settings.screen_model = areas_left` keeps the page with its own list and the search in the header', async () => {
    renderAt('/settings/bank', transport('areas_left'));
    const rail = await screen.findByRole('navigation', { name: 'Bereiche' });
    await waitFor(() => expect(rail).not.toHaveClass('settings-rail--docked'));
    expect(rail.querySelector('.settings-dock-title')).toBeNull();
    const header = document.querySelector('.settings-main .surface-header') as HTMLElement;
    expect(within(header).getByRole('searchbox', { name: 'Einstellung suchen' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Ansicht anpassen' })).toBeInTheDocument();
  });
});
