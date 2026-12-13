/**
 * The one FIXED row of the Einstellungen (owner, 12.12.2026): what TILL does before a database upgrade. The choice is
 * the environment variable the TILL process was started with, so no settings verb reads or writes it; the Studio
 * builds the row from `list_restorable_backups` (`beforeUpgrade`) and adds it to the catalog it read, so the row
 * stands in the Daten area, is found by its exact name, and cannot be moved.
 *
 * What these hold: the row shows the value in words, with the control held, no reset and no history, and the padlock
 * says where the choice is made; its tip names the folder and the variable; the search finds it by its full name, in
 * both screen models; no settings verb is ever called for it; an instance that refuses the read (a served one) shows
 * no such row. SYNTHETIC BY CONSTRUCTION: the catalogue, the folder and the answers below are invented.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { PrefsProvider, PrefsStore, resetPrefsModuleForTests } from '../../lib/prefs';
import { HOST_BACKUP_KEY, hostBackupEntry, resetSettingsCatalogForTests, withHostRow, type SettingsAreaEntry, type SettingsCatalog } from '../../lib/settings-index';
import { Settings } from './Settings';

const T = (en: string, de: string) => ({ en, 'de-CH': de });
const NO_KW = { en: [], 'de-CH': [] };
const AREAS: SettingsAreaEntry[] = [
  { id: 'bank', label: T('Bank', 'Bank'), icon: 'bank', keywords: NO_KW, pages: [], agentMayChange: false },
  { id: 'daten', label: T('Data', 'Daten'), icon: 'migration', keywords: NO_KW, pages: [], agentMayChange: false },
];
const FOLDER = '/invented/support/backups/pre-upgrade';
const LABEL = 'Sicherung vor einem Upgrade';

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

type Call = { action: string; input: Record<string, unknown> };

/** `mode` null: the instance refuses the machine read, as a served one does. */
function engine(mode: 'required' | 'try' | 'off' | null) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'settings_list') return { status: 200, body: { ok: true, settings: [FX], unanswered: [], areas: AREAS } };
    if (action === 'prefs_list') return { status: 200, body: { ok: true, prefs: [], areas: [] } };
    if (action === 'list_restorable_backups') {
      if (mode === null) return { status: 403, body: { ok: false, error: 'forbidden' } };
      return {
        status: 200,
        body: { ok: true, directory: '/invented/support/backups', currentSchemaVersion: 32, backups: [], beforeUpgrade: { mode, variable: 'TILL_PRE_UPGRADE_BACKUP', folder: FOLDER } },
      };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, calls };
}

function renderAt(path: string, t: Transport, screenModel?: string) {
  const store = screenModel === undefined ? undefined : new PrefsStore(null, null, { useCache: false });
  store?.seed('settings.screen_model', screenModel ?? '');
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TillClientProvider client={new TillClient(t)}>
        <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: () => true }}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <PrefsProvider {...(store !== undefined ? { store } : {})}>
                <Settings />
              </PrefsProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </CapabilitiesContext.Provider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

const rowOf = (key: string) => document.querySelector(`.setting-row[data-key="${key}"]`) as HTMLElement | null;
const hostRow = () => rowOf(HOST_BACKUP_KEY);
const settingsVerbs = (calls: Call[]) => calls.filter((c) => c.action === 'settings_set' || c.action === 'settings_reset' || c.action === 'settings_history');

beforeEach(() => {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
});

describe('the fixed row: what TILL does before a database upgrade', () => {
  it('by topic (the default): the row stands with the Daten rows, says the value in words, and cannot be moved', async () => {
    const e = engine('required');
    renderAt('/settings/daten', e.transport);
    await waitFor(() => expect(hostRow()).not.toBeNull());
    const row = hostRow()!;
    expect(row).toHaveTextContent(LABEL);
    expect(row).toHaveTextContent('Pflicht');
    // The control says the value in words, never the raw one, and it is held; and the padlock says where the choice is made, not that a right is missing.
    const controls = [...row.querySelectorAll('button[role="radio"], [role="combobox"], select, input')];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control).toBeDisabled();
      expect(control.textContent).not.toMatch(/required|try|off/);
    }
    expect(within(row).getByLabelText('Das legst du beim Start von TILL fest, nicht hier.')).toBeInTheDocument();
    expect(within(row).queryByLabelText('Dafür fehlt dir das Recht in diesem Arbeitsbereich.')).toBeNull();
    // No reset, no history: nothing here was ever changed by a settings verb.
    expect(within(row).queryByRole('button', { name: /Standard|Änderungen/ })).toBeNull();
    expect(row).not.toHaveAttribute('data-changed');
    expect(settingsVerbs(e.calls)).toEqual([]);
  });

  it('the tip names the folder the copies go to and the variable that carries the choice', async () => {
    const e = engine('try');
    renderAt('/settings/daten', e.transport);
    await waitFor(() => expect(hostRow()).not.toBeNull());
    const row = hostRow()!;
    expect(row).toHaveTextContent('Versuchen');
    const tip = document.getElementById(row.getAttribute('aria-describedby') ?? '');
    expect(tip).not.toBeNull();
    expect(tip).toHaveTextContent(FOLDER);
    expect(tip).toHaveTextContent('TILL_PRE_UPGRADE_BACKUP');
    expect(tip).toHaveTextContent('Pflicht (Standard): ohne Kopie kein Upgrade.');
  });

  it('the search finds it by its exact name, by topic', async () => {
    const user = userEvent.setup();
    const e = engine('off');
    renderAt('/settings', e.transport);
    await screen.findByRole('searchbox', { name: 'Einstellung suchen' });
    await waitFor(() => expect(e.calls.some((c) => c.action === 'list_restorable_backups')).toBe(true));
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), LABEL);
    await waitFor(() => expect(hostRow()).not.toBeNull());
    expect(hostRow()).toHaveTextContent('Aus');
    expect(rowOf('bank.fx_mode')).toBeNull();
  });

  it('by area (settings.screen_model = areas_left): the same row, and the search finds it there too', async () => {
    const user = userEvent.setup();
    const e = engine('required');
    renderAt('/settings/daten', e.transport, 'areas_left');
    await waitFor(() => expect(hostRow()).not.toBeNull());
    expect(hostRow()).toHaveTextContent('Pflicht');
    expect(within(hostRow()!).getByLabelText('Das legst du beim Start von TILL fest, nicht hier.')).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: 'Einstellung suchen' }), 'Datenbank-Upgrade');
    await waitFor(() => expect(screen.getByRole('region', { name: 'Treffer' })).toBeInTheDocument());
    expect(hostRow()).not.toBeNull();
    expect(rowOf('bank.fx_mode')).toBeNull();
    expect(settingsVerbs(e.calls)).toEqual([]);
  });

  it('an instance that refuses the machine read shows no such row, and nothing else changes', async () => {
    const e = engine(null);
    renderAt('/settings/bank', e.transport, 'areas_left');
    await waitFor(() => expect(rowOf('bank.fx_mode')).not.toBeNull());
    expect(e.calls.some((c) => c.action === 'list_restorable_backups')).toBe(true);
    expect(hostRow()).toBeNull();
    expect(document.body.textContent).not.toContain(LABEL);
  });

  it('the machine read is asked once per page load, however often the settings are read again', async () => {
    const e = engine('required');
    const first = renderAt('/settings/daten', e.transport);
    await waitFor(() => expect(hostRow()).not.toBeNull());
    first.unmount();
    renderAt('/settings/bank', e.transport);
    await waitFor(() => expect(e.calls.filter((c) => c.action === 'settings_list').length).toBeGreaterThanOrEqual(1));
    expect(e.calls.filter((c) => c.action === 'list_restorable_backups')).toHaveLength(1);
  });
});

describe('hostBackupEntry and withHostRow', () => {
  const catalog: SettingsCatalog = { settings: [FX as never], unanswered: [], areas: AREAS };

  it('an answer without the facts, or with a value it does not know, builds no row', () => {
    expect(hostBackupEntry(null)).toBeNull();
    expect(hostBackupEntry({ ok: false, error: 'forbidden' })).toBeNull();
    expect(hostBackupEntry({ ok: true, backups: [] })).toBeNull();
    expect(hostBackupEntry({ beforeUpgrade: { mode: 'sometimes', variable: 'TILL_PRE_UPGRADE_BACKUP', folder: FOLDER } })).toBeNull();
    expect(hostBackupEntry({ beforeUpgrade: { mode: 'try', variable: 'TILL_PRE_UPGRADE_BACKUP' } })).toBeNull();
  });

  it('the row is fixed, sits in the Daten area and carries its words in both languages', () => {
    const row = hostBackupEntry({ beforeUpgrade: { mode: 'off', variable: 'TILL_PRE_UPGRADE_BACKUP', folder: FOLDER } });
    expect(row).not.toBeNull();
    expect(row!.fixed).toBe(true);
    expect(row!.section).toBe('daten');
    expect(row!.value).toBe('off');
    expect(row!.overridden).toBe(false);
    expect(row!.presentation.label).toEqual({ 'de-CH': LABEL, en: 'Backup before an upgrade' });
    expect(row!.description.en).toContain(FOLDER);
  });

  it('the row joins a catalog that has its area, once, and leaves any other catalog as it was', () => {
    const row = hostBackupEntry({ beforeUpgrade: { mode: 'required', variable: 'TILL_PRE_UPGRADE_BACKUP', folder: FOLDER } })!;
    const merged = withHostRow(catalog, row)!;
    expect(merged.settings.map((s) => s.key)).toEqual([HOST_BACKUP_KEY, 'bank.fx_mode']);
    expect(withHostRow(merged, row)!.settings.map((s) => s.key)).toEqual([HOST_BACKUP_KEY, 'bank.fx_mode']);
    const noDaten: SettingsCatalog = { ...catalog, areas: AREAS.filter((a) => a.id !== 'daten') };
    expect(withHostRow(noDaten, row)).toBe(noDaten);
    expect(withHostRow(catalog, null)).toBe(catalog);
    expect(withHostRow(null, row)).toBeNull();
  });
});
