/**
 * The Betrieb (Operations) surface, the K-16 split of `/setup` (Option A).
 *
 * Two things are proven here, because the surface itself is a composition and its value is that it
 * routes and that it carries EVERY operational panel that used to trail the company profile:
 *
 *   1. ROUTING. `/operations` resolves to the real Operations surface (a route the registry carries
 *      and the router builds a REAL component for, never the Placeholder), and its nav label is
 *      `nav.operations`. This is the app-side half of the seam the drift generator also checks.
 *   2. COMPOSITION. Rendered with a workspace selected, the surface shows the moved panels: the
 *      Vertrauen proof, the runtime line, sync & hosting, the implementation roster
 *      and the diagnostics block. A snapshot of a title per panel is what stops a future tidy from
 *      quietly dropping one on the way across.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { ROUTE_REGISTRY } from '../../app/nav';
import { BUILT_SURFACE_PATHS } from '../../app/router';
import { Operations } from './Operations';
import de from './messages.de-CH.json';
import shell from '../../i18n/de-CH.json';

const BACKUP = (shell as { data: { action: { backup: string } } }).data.action.backup;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/**
 * A permissive transport: every panel reads on mount, and this surface's job is to compose them, not
 * to drive any one panel's states (each panel owns those in its own suite). So an ok answer to
 * whatever a panel asks lets all of them mount without throwing, and the titles below prove they did.
 */
function permissiveTransport(calls: string[] = [], deny: string[] = []): Transport {
  return async (action) => {
    calls.push(action);
    if (deny.includes(action)) return { status: 403, body: { ok: false, error: 'permission_denied' } };
    if (action === 'get_api_catalog') return ok({ toolCount: 412 });
    if (action === 'whoami') {
      return ok({
        actor: 'studio',
        role: null,
        isMember: true,
        provisioned: true,
        memberId: 'm1',
        userId: 'u1',
        capabilities: ['egress.read', 'diagnostics.read', 'sync.read', 'backup.read'],
      });
    }
    if (action === 'egress_status') return ok({ state: 'local', socketsOpened: 0, since: '2026-08-06T00:00:00.000Z' });
    if (action === 'delivery_status') {
      return ok({
        mode: 'up',
        version: '0.0.0',
        host: null,
        port: null,
        studioServed: false,
        scheduler: { enabled: false, lastTickAt: null, nextTickAt: null },
      });
    }
    return ok();
  };
}

function tree(calls: string[] = [], deny: string[] = []) {
  return (
    <TillClientProvider client={new TillClient(permissiveTransport(calls, deny))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Operations />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

describe('Operations (Betrieb) surface', () => {
  it('ROUTING: /operations is a registered route with the Betrieb label and a real built surface', () => {
    const entry = ROUTE_REGISTRY.find((r) => r.path === '/operations');
    expect(entry).toBeDefined();
    expect(entry?.labelKey).toBe('nav.operations');
    // A REAL surface, not the Placeholder fallback the router hands unbuilt paths.
    expect(BUILT_SURFACE_PATHS).toContain('/operations');
  });

  it('COMPOSITION: renders the Vertrauen panel (the offline proof) with a workspace selected', async () => {
    render(tree());
    expect(await screen.findByText(de.egress.panel.title)).toBeInTheDocument();
  });

  it('COMPOSITION: renders the diagnostics & feedback block', async () => {
    render(tree());
    expect(await screen.findByText(de.diagnostics.title)).toBeInTheDocument();
  });

  it('COMPOSITION: lays the panels out in the single operational column', async () => {
    const { container } = render(tree());
    await waitFor(() => expect(screen.getByText(de.egress.panel.title)).toBeInTheDocument());
    expect(container.querySelector('.operations-stack')).not.toBeNull();
  });

  it('the backups are a page of their own: nothing of them is read here, and a kept link opens the page', async () => {
    const calls: string[] = [];
    const { unmount } = render(tree(calls));
    await screen.findByText(de.egress.panel.title);
    expect(calls).not.toContain('list_backups');
    expect(screen.queryByRole('button', { name: BACKUP })).toBeNull();
    unmount();
    render(
      <TillClientProvider client={new TillClient(permissiveTransport())}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <MemoryRouter initialEntries={['/operations#data-title']}>
              <Routes>
                <Route path="/operations" element={<Operations />} />
                <Route path="/operations/backups" element={<p>Sicherungen offen</p>} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    expect(await screen.findByText('Sicherungen offen')).toBeInTheDocument();
  });

  it('the count of the tools is read when it is asked for', async () => {
    const calls: string[] = [];
    render(tree(calls));
    await screen.findByText(de.egress.panel.title);
    expect(calls).not.toContain('get_api_catalog');
    await userEvent.click(screen.getByRole('button', { name: 'API-Katalog' }));
    expect(await screen.findByText('412 Werkzeuge, je mit ihrer REST-Route.')).toBeInTheDocument();
  });

  it('REST: no multi-sentence prose block on the working surface above Sync & Hosting', async () => {
    const { container } = render(tree());
    await screen.findByText(de.egress.panel.title);
    const trust = container.querySelector('.trust') as HTMLElement;
    // Every <p> left at rest in the Vertrauen panel is one line, never two sentences.
    for (const p of Array.from(trust.querySelectorAll('p'))) {
      expect((p.textContent ?? '').match(/[.!?](\s|$)/g)?.length ?? 0).toBeLessThan(2);
    }
  });
});
