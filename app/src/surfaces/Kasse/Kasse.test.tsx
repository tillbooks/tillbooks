/**
 * D243, the Kasse page to the owner's pick of 25.11.2026: layout A (tabs, the default) with its counts and the
 * counter sale's way to be switched on, and layout C (`cash.page_layout` = statement) with the Kassen as tiles,
 * the day heads with Anfang and Ende, and the Kassensturz opened in place. Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { Kasse } from './Kasse';

const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

const row = (entryId: string, date: string, text: string, inMinor: number, outMinor: number, balanceMinor: number) => ({
  entryId,
  date,
  belegNumber: entryId.toUpperCase(),
  text,
  inMinor,
  outMinor,
  balanceMinor,
  reasonCode: null,
  reasonName: null,
  party: null,
  purpose: null,
  eigenbeleg: true,
  belegFileIds: [],
  source: 'manual',
  reversesEntryId: null,
});

const BOOK = {
  register: { id: 'laden', name: 'Kasse Laden Lindengrund', currency: 'CHF', ledgerAccountNumber: '1000' },
  from: '2026-11-01',
  to: '2026-11-30',
  openingMinor: 30_000,
  closingMinor: 41_000,
  columns: ['date', 'belegNumber', 'text', 'inMinor', 'outMinor', 'balanceMinor', 'reasonName', 'party'],
  rows: [
    row('k1', '2026-11-20', 'Bar aus dem Tagesumsatz', 15_000, 0, 45_000),
    row('k2', '2026-11-20', 'Porto', 0, 2_000, 43_000),
    row('k3', '2026-11-21', 'Kaffee und Milch', 0, 2_000, 41_000),
  ],
  negativeDays: 0,
};

const pref = (key: string, value: string, values: string[]) => ({
  key,
  value,
  default: values[0],
  isDefault: value === values[0],
  stale: false,
  scope: 'person',
  schema: { type: 'enum', values },
  area: { id: 'cash', label: { en: 'Cash', 'de-CH': 'Kasse' } },
  label: { en: key, 'de-CH': key },
  description: { en: 'x', 'de-CH': 'x' },
  valueLabels: null,
});

function routes(layout: 'tabs' | 'statement', pos: 'on' | 'off' = 'off'): Record<string, RestResponse> {
  return {
    prefs_list: okBody({ prefs: [pref('cash.page_layout', layout, ['tabs', 'statement']), pref('cash.closed_days', 'show', ['show', 'hide'])] }),
    list_cash_registers: okBody({
      registers: [
        { id: 'laden', name: 'Kasse Laden Lindengrund', currency: 'CHF', ledgerAccountNumber: '1000', isDefault: true, archived: false },
        { id: 'markt', name: 'Kasse Wochenmarkt', currency: 'CHF', ledgerAccountNumber: '1007', isDefault: false, archived: false },
      ],
    }),
    list_cash_reasons: okBody({ reasons: [] }),
    list_saved_views: okBody({ savedViews: [] }),
    cash_book: okBody(BOOK),
    list_cash_days: okBody({ closed: [{ businessDay: '2026-11-20', closed: true, zNumbers: [287] }], open: [] }),
    list_cash_counts: okBody({ counts: [{ id: 'c1', businessDay: '2026-11-21', differenceMinor: -235, confirmed: false }] }),
    settings_get: okBody({ setting: { key: 'pos.enabled', value: pos } }),
  };
}

function renderPage(r: Record<string, RestResponse>, url = '/kasse', caps: Capabilities = ALLOW_ALL) {
  const transport: Transport = async (action) => r[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  render(
    <MemoryRouter initialEntries={[url]}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <PrefsProvider>
                <Kasse />
              </PrefsProvider>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetPrefsModuleForTests();
});

describe('Kasse page (D243, the pick of 25.11.2026)', () => {
  it('A by default: five tabs with their counts, the gear and the download in the head', async () => {
    renderPage(routes('tabs'));
    expect(await screen.findByRole('tab', { name: 'Kassenbuch 3' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Kassensturz 1' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Kassen 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kassenbuch herunterladen/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ansicht anpassen/ })).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Kassenbuchung erfassen' })).toBeInTheDocument();
  });

  it('the Verkauf tab, while pos.enabled is off, offers to switch it on', async () => {
    renderPage(routes('tabs', 'off'), '/kasse?tab=verkauf');
    const link = await screen.findByRole('link', { name: 'Einschalten' });
    expect(link.getAttribute('href')).toBe('/settings/verkauf?focus=pos.enabled');
  });

  it('C: the Kassen as tiles over one statement, a head per day with Anfang, Ende and its state', async () => {
    renderPage(routes('statement'));
    const tiles = await screen.findByRole('group', { name: 'Kassen' });
    expect(within(tiles).getByRole('button', { name: /Kasse Laden Lindengrund/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(tiles).getByRole('button', { name: /Kasse Wochenmarkt/ })).toHaveAttribute('aria-pressed', 'false');
    expect(await screen.findByText(/Anfang CHF 430\.00 · Ende CHF 410\.00/)).toBeInTheDocument();
    expect(screen.getByText(/Anfang CHF 300\.00 · Ende CHF 430\.00/)).toBeInTheDocument();
    expect(screen.getByText('Abgeschlossen')).toBeInTheDocument();
    expect(screen.getByText('Bestätigung offen')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Kassenbuch/ })).toBeNull();
  });

  it('C: «Zählen» on an open day opens the Kassensturz in place, the cross returns to the statement', async () => {
    renderPage({ ...routes('statement'), cash_count_expected: okBody({ expectedMinor: 41_000 }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Zählen' }));
    expect(await screen.findByRole('heading', { name: 'Kassensturz' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Schliessen/ }));
    expect(await screen.findByRole('group', { name: 'Kassen' })).toBeInTheDocument();
  });

  it.each([
    ['tabs', 'Reiter'],
    ['statement', 'Auszug'],
  ] as const)('the gear\'s «Seite zeigen als» marks the person\'s value (%s) as chosen', async (layout, word) => {
    renderPage(routes(layout));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Ansicht anpassen/ }));
    const row = await screen.findByRole('radiogroup', { name: 'Seite zeigen als' });
    expect(within(row).getByRole('radio', { name: word })).toHaveAttribute('aria-checked', 'true');
  });

  it('choosing «Auszug» in the gear switches A to C at once', async () => {
    renderPage({ ...routes('tabs'), prefs_set: okBody({ key: 'cash.page_layout', value: 'statement', previousValue: 'tabs', isDefault: false, changed: true }) });
    const user = userEvent.setup();
    expect(await screen.findByRole('tab', { name: 'Kassenbuch 3' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Ansicht anpassen/ }));
    await user.click(within(await screen.findByRole('radiogroup', { name: 'Seite zeigen als' })).getByRole('radio', { name: 'Auszug' }));
    expect(await screen.findByRole('group', { name: 'Kassen' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Kassenbuch/ })).toBeNull();
  });

  /** cash-2: what the engine answers every read of the page without `cash.read`. */
  const DENIED: RestResponse = { status: 403, body: { ok: false, error: 'permission_denied', capability: 'cash.read' } };
  const deniedRoutes = (layout: 'tabs' | 'statement') => ({
    ...routes(layout),
    ...Object.fromEntries(['list_cash_registers', 'list_cash_reasons', 'cash_book', 'list_cash_days', 'list_cash_counts'].map((a) => [a, DENIED])),
  });
  const expectClosedDoor = async () => {
    expect(await screen.findByRole('note')).toHaveTextContent('Kein ZugriffDafür brauchst du das Recht «Kasse, Sollbestand und Kassenberichte ansehen».');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('permission_denied');
    expect(screen.queryByRole('form', { name: 'Kassenbuchung erfassen' })).toBeNull();
    expect(screen.queryByText('Noch keine Einträge')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
  };

  it.each(['tabs', 'statement'] as const)('cash-2: without the right to see the cash the page is the padlock (%s), no code, no form, no empty list', async (layout) => {
    renderPage(deniedRoutes(layout), '/kasse', { ...ALLOW_ALL, can: (c: string) => c !== 'cash.read' });
    await expectClosedDoor();
  });

  it("cash-2: the engine's own refusal closes the page too, while the person's rights are not known yet", async () => {
    renderPage(deniedRoutes('tabs'));
    await expectClosedDoor();
  });

  it('cash-2: who may sell but not see the cash keeps the sale, alone and without an empty list', async () => {
    const seller: Capabilities = { ...ALLOW_ALL, whoami: { actor: 'u_1', provisioned: true, isMember: true, memberId: 'm_1', userId: 'u_1', role: 'verkauf', capabilities: ['cash.enter'] }, can: (c: string) => c !== 'cash.read' };
    const sells = { ...deniedRoutes('tabs'), settings_get: okBody({ setting: { key: 'pos.enabled', value: 'on' } }), list_items: okBody({ items: [] }) };
    renderPage(sells, '/kasse', seller);
    expect(await screen.findByRole('button', { name: 'Verkaufen' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Kein Zugriff' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Art' })).toBeNull();
    cleanup();
    renderPage({ ...sells, settings_get: okBody({ setting: { key: 'pos.enabled', value: 'off' } }) }, '/kasse', seller);
    await expectClosedDoor();
  });

  it('cash-2: a refused cash book opens the sale to nobody while whoami has not answered', async () => {
    const waiting: Capabilities = { ...ALLOW_ALL, whoami: null, status: 'loading', can: (c: string) => c !== 'cash.read' };
    renderPage({ ...deniedRoutes('tabs'), settings_get: okBody({ setting: { key: 'pos.enabled', value: 'on' } }), list_items: okBody({ items: [] }) }, '/kasse', waiting);
    await expectClosedDoor();
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(screen.queryByRole('button', { name: 'Verkaufen' })).toBeNull();
    await expectClosedDoor();
  });
});
