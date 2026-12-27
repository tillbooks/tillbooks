/**
 * The Settings row speaks the screen's language: in English the reset button and the history clock carry English
 * names, never the German vocabulary default ("Auf Standard zurück", "Änderungen"). A changed row shows both tools.
 * SYNTHETIC BY CONSTRUCTION: the catalogue and the answers below are invented.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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
const AREAS: SettingsAreaEntry[] = [{ id: 'bank', label: T('Bank', 'Bank'), icon: 'bank', keywords: NO_KW, pages: [], agentMayChange: false }];

const CHANGED = {
  key: 'bank.fx_mode',
  value: 'facts_only',
  default: 'propose_split',
  section: 'bank',
  schema: { type: 'enum', values: ['propose_split', 'facts_only'] },
  overridden: true,
  owningCapability: 'manage_settings',
  dialCapability: 'customize',
  label: T('Card payments in a foreign currency', 'Kartenzahlungen in Fremdwährung'),
  description: T('A description.', 'Eine Beschreibung.'),
  humanOnly: false,
  askFirst: false,
  answered: true,
  updatedAt: '2026-12-01T10:00:00.000Z',
  updatedBy: 'u1',
  presentation: {
    subgroup: T('Bank lines', 'Bankzeilen'),
    label: T('Card payments in a foreign currency', 'Kartenzahlungen in Fremdwährung'),
    valueLabels: { propose_split: T('Split', 'Aufteilen'), facts_only: T('Facts only', 'Nur Fakten') },
    keywords: NO_KW,
  },
};

const transport: Transport = async (action): Promise<RestResponse> => {
  if (action === 'settings_list') return { status: 200, body: { ok: true, settings: [CHANGED], unanswered: [], areas: AREAS } };
  if (action === 'prefs_list') return { status: 200, body: { ok: true, prefs: [], areas: [] } };
  return { status: 404, body: { ok: false, error: 'unknown_action' } };
};

const GERMAN = /Auf Standard zurück|Änderungen|Schliessen|Ausblenden|Abbrechen|Einstellungen|Herunterladen/;

beforeEach(() => {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
});

describe('the Settings row in English', () => {
  it('names its reset and history tools in English and shows no German button label', async () => {
    render(
      <MemoryRouter initialEntries={['/settings/bank']}>
        <TillClientProvider client={new TillClient(transport)}>
          <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: () => true }}>
            <I18nProvider initialLocale="en">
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
    await waitFor(() => expect(document.querySelector('.setting-row[data-key="bank.fx_mode"]')).not.toBeNull());
    expect(screen.getAllByRole('button', { name: /Reset to default/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /Changes/ }).length).toBeGreaterThan(0);
    const german = screen.getAllByRole('button').filter((b) => GERMAN.test(b.getAttribute('aria-label') ?? b.textContent ?? ''));
    expect(german.map((b) => b.getAttribute('aria-label'))).toEqual([]);
  });
});
