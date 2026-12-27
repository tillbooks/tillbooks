/**
 * G23 (D230), Konfiguration: a template opens the Vorschau in words with the money mark, Übernehmen applies it
 * with the preview's digest, a refusal hides Übernehmen, the actions are hidden without manage_settings.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { ConfigurationPage, type DiffDto } from './Configuration';

const L = (de: string, en: string) => ({ 'de-CH': de, en });
const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });
const STANDARD = { format: 'till.config', formatVersion: 1, meta: { id: 'freelancer', label: L('Freelancer, Dienstleistungen', 'Freelancer') }, layers: {} };
const DIFF: DiffDto = {
  items: [
    { layer: 'settings', path: 'settings.payroll.month_guard', change: 'add', words: L('Zweite Lohnbuchung: von Ablehnen auf Warnen', 'x'), moneyPath: true, humanOnly: false, widensAgent: false },
    { layer: 'forms', path: 'forms.item', change: 'add', words: L('Artikel: Lager ausgeblendet', 'x'), moneyPath: false, humanOnly: false, widensAgent: false },
  ],
  refusals: [],
  retired: [],
  notApplied: [{ path: 'settings.secrets.allow_env', why: 'computer' }],
  notAppliedWords: { computer: L('gilt für einen anderen Computer', 'describes another computer') },
  same: 0,
  kept: 3,
  previewSha256: 'abc123',
};

function renderPage(routes: Record<string, RestResponse | ((i: Record<string, unknown>) => RestResponse)>, caps: Capabilities = ALLOW_ALL, entry = '/configuration') {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const route = routes[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <ConfigurationPage workspaceId="ws_test" />
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

describe('Konfiguration (G23)', () => {
  it('a template opens the preview in words; Übernehmen sends the preview digest', async () => {
    const calls = renderPage({
      config_standards: okBody({ standards: [STANDARD] }),
      config_diff: okBody(DIFF as unknown as Record<string, unknown>),
      config_apply: okBody({ applied: 2 }),
    });
    await userEvent.click(screen.getByRole('button', { name: /Vorlagen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Vorschau/ }));
    const preview = await screen.findByTestId('configuration-preview');
    expect(preview).toHaveTextContent('Zweite Lohnbuchung: von Ablehnen auf Warnen');
    expect(preview).toHaveTextContent('CHF');
    expect(preview).toHaveTextContent('Nicht übernommen (1)');
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen (2)' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'config_apply')).toBe(true));
    expect(calls.find((c) => c.action === 'config_apply')?.input.expectPreviewSha256).toBe('abc123');
    expect(await screen.findByText('2 Änderungen übernommen.')).toBeInTheDocument();
  });

  it('a refusal hides Übernehmen', async () => {
    renderPage({
      config_standards: okBody({ standards: [STANDARD] }),
      config_diff: okBody({ ...DIFF, refusals: [{ path: 'settings.payroll.month_guard', code: 'invalid_setting_value' }] } as unknown as Record<string, unknown>),
    });
    await userEvent.click(screen.getByRole('button', { name: /Vorlagen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Vorschau/ }));
    expect(await screen.findByText('Dieser Wert ist nicht erlaubt.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Übernehmen/ })).toBeNull();
  });

  it('a package that would move the stock account names the settings as the place, no code', async () => {
    renderPage({
      config_standards: okBody({ standards: [STANDARD] }),
      config_diff: okBody({ ...DIFF, refusals: [{ path: 'settings.inventory.control_account', code: 'stock_account_person_only' }] } as unknown as Record<string, unknown>),
    });
    await userEvent.click(screen.getByRole('button', { name: /Vorlagen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Vorschau/ }));
    expect(await screen.findByText('Das Lagerkonto änderst du von Hand unter Einstellungen, «Konto für den Lagerbestand».')).toBeInTheDocument();
    expect(screen.queryByText(/stock_account_person_only/)).toBeNull();
  });

  it('without manage_settings only Exportieren is offered', () => {
    renderPage({}, { ...ALLOW_ALL, can: (c) => c !== 'manage_settings' });
    expect(screen.getByRole('button', { name: /Exportieren/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Importieren/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Vorlagen/ })).toBeNull();
  });

  it('?vorlage= opens that standard package\'s Vorschau at once, and applies nothing (Erste Schritte, pick C)', async () => {
    const GRUPPE = { format: 'till.config', formatVersion: 1, meta: { id: 'gruppe', label: L('Mehrere Firmen', 'Several companies') }, layers: {} };
    const calls = renderPage(
      { config_standards: okBody({ standards: [STANDARD, GRUPPE] }), config_diff: okBody(DIFF as unknown as Record<string, unknown>) },
      ALLOW_ALL,
      '/configuration?vorlage=gruppe',
    );
    expect(await screen.findByTestId('configuration-preview')).toHaveTextContent('Mehrere Firmen');
    const diff = calls.find((c) => c.action === 'config_diff');
    expect((diff?.input.package as { meta: { id: string } }).meta.id).toBe('gruppe');
    expect(calls.some((c) => c.action === 'config_apply')).toBe(false);
  });
});
