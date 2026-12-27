/**
 * A46 K2 (US-A46.22, D278; code critic F2): a book in no group shows no group word in the palette or the menu
 * candidates; a group seat finds the Konzern page in the palette. The settings half is the engine's: `settings_list`
 * lists the Konzernkonto keys only to a group seat (test/konzern/k2-critic-fixes.test.mjs). Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { KeyboardProvider } from '../../app/keyboard';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { SearchPalette } from '../Search/SearchPalette';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { ADDABLE_OFF_RAIL, canonicalMenuLayout, menuAddCandidates } from '../../app/nav';
import { DEFAULT_BOOK_AREAS } from '../../../../src/core/settings/bookAreas.js';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function tree(routes: Record<string, RestResponse>) {
  const transport: Transport = async (action) => routes[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  return (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_solo">
          <CapabilitiesContext.Provider value={ALLOW_ALL}>
            <MemoryRouter initialEntries={['/overview']}>
              <KeyboardProvider>
                <SearchPalette />
              </KeyboardProvider>
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetSettingsCatalogForTests();
});

describe('Konzern in a book outside a group (US-A46.22)', () => {
  it('the palette offers no Konzern page to a book in no group', async () => {
    render(tree({ ic_vat_map_list: ok({ rows: [] }) }));
    await userEvent.keyboard('{Control>}k{/Control}');
    await userEvent.type(screen.getByRole('combobox'), 'Konzern');
    // The palette answers the typed word with its ask-the-agent row; no screen row may be a Konzern page.
    await screen.findByRole('group', { name: /Frag den Agenten|Ask the agent/ });
    expect(screen.queryByRole('option', { name: /^(Konzern|Gruppe)$/ })).toBeNull();
  });

  it('a group seat finds the Konzern page in the palette', async () => {
    render(tree({ ic_vat_map_list: ok({ rows: [], seat: { members: [], partners: [] } }) }));
    await userEvent.keyboard('{Control>}k{/Control}');
    await userEvent.type(screen.getByRole('combobox'), 'Konzern');
    expect(await screen.findByRole('option', { name: /^Konzern$/ })).toBeInTheDocument();
  });

  it('the Konzern pages are never a menu candidate', () => {
    expect(ADDABLE_OFF_RAIL).not.toContain('konzern');
    expect(ADDABLE_OFF_RAIL).not.toContain('konzern-settings');
    const areasOn = new Set(DEFAULT_BOOK_AREAS);
    for (const target of ['favourites', 'menu']) {
      const ids = menuAddCandidates(canonicalMenuLayout(), { target, areasOn, favourites: [] }).map((c) => c.navId);
      expect(ids.filter((id) => id.startsWith('konzern'))).toEqual([]);
    }
  });
});
