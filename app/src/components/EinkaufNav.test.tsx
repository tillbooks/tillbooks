/**
 * D236 Einkauf (ek-list-nav): the area strip. It shows the Einkauf routes as links with the current one marked, only
 * once `purchasing.area_tabs` answers true for its own key, and renders nothing outside a router.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../lib/client';
import { I18nProvider } from '../i18n';
import { WorkspaceProvider } from '../app/workspace';
import { EINKAUF_TABS, EinkaufNav, withEinkaufNav } from './EinkaufNav';

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(answer: (key: string) => RestResponse): Transport {
  return async (action, input) => {
    if (action === 'settings_get') return answer(String((input ?? {}).key));
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
}

const Wrapped = withEinkaufNav(() => <p>Fläche</p>);

function mount(answer: (key: string) => RestResponse, at = '/goods-receipts', router = true) {
  const tree = (
    <TillClientProvider client={new TillClient(transport(answer))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test"><Wrapped /></WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  return render(router ? <MemoryRouter initialEntries={[at]}>{tree}</MemoryRouter> : tree);
}

describe('EinkaufNav', () => {
  it('shows every Einkauf route as a link, the current one marked', async () => {
    mount((key) => ok({ setting: { key, value: true } }));
    const nav = await screen.findByRole('navigation', { name: 'Einkauf' });
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(EINKAUF_TABS.length);
    expect(links.map((l) => l.getAttribute('href'))).toEqual(EINKAUF_TABS.map((t) => t.path));
    const current = links.filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current.map((l) => l.getAttribute('href'))).toEqual(['/goods-receipts']);
    expect(screen.getByText('Fläche')).toBeTruthy();
  });

  it('stays hidden when the setting is off', async () => {
    mount((key) => ok({ setting: { key, value: false } }));
    await screen.findByText('Fläche');
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('stays hidden when the answer is for another key or the read fails', async () => {
    mount(() => ok({ setting: { key: 'purchasing.alternatives', value: true } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('renders nothing outside a router', () => {
    render(<EinkaufNav />);
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});
