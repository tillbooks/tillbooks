/**
 * D264: Einstellungen › Agent › API-Tokens. Minting shows the token once, the list never carries a
 * secret, revoking asks first, and a local install renders nothing. SYNTHETIC.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { ApiTokens } from './ApiTokens';

const SECRET = 'tillpat_abcdefghijklmnopqrst_' + 'S'.repeat(43);

function caps(served: boolean): Capabilities {
  return {
    whoami: {
      actor: 'member:u1',
      provisioned: true,
      isMember: true,
      memberId: 'm1',
      userId: 'u1',
      role: 'owner',
      capabilities: [],
      identitySource: served ? 'served_subject' : 'local_client',
    },
    can: () => true,
    refresh: () => undefined,
  };
}

type Tok = { id: string; label: string; createdAt: string; expiresAt: string; lastUsedAt: string | null; state: string };

function world(served = true, seed: Tok[] = []) {
  // Seeded before the first render: the list loads in the mount effect.
  const tokens: Tok[] = [...seed];
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    const i = input as Record<string, unknown>;
    calls.push({ action, input: i });
    const body = (b: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true as const, ...b } });
    if (action === 'list_api_tokens') return body({ tokens: tokens.map((x) => ({ ...x })), maxDays: 365 });
    if (action === 'mint_api_token') {
      tokens.push({ id: 'tok1', label: String(i.label), createdAt: '2026-12-08T10:00:00.000Z', expiresAt: '2027-03-08T10:00:00.000Z', lastUsedAt: null, state: 'active' });
      return body({ id: 'tok1', label: i.label, token: SECRET, expiresAt: '2027-03-08T10:00:00.000Z' });
    }
    if (action === 'revoke_api_token') {
      const t = tokens.find((x) => x.id === i.tokenId);
      if (t !== undefined) t.state = 'revoked';
      return body({ tokenId: i.tokenId, revoked: true });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const view = render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps(served)}>
              <ApiTokens />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { tokens, calls, view };
}

beforeEach(() => {
  installMemoryStorage();
});

describe('ApiTokens', () => {
  it('mints a token, shows it once, and hides it for good', async () => {
    const { calls } = world();
    await userEvent.click(await screen.findByRole('button', { name: 'Neues Token' }));
    await userEvent.type(screen.getByPlaceholderText('z. B. Claude Desktop'), 'Claude Desktop');
    await userEvent.click(screen.getByRole('radio', { name: '30 Tage' }));
    await userEvent.click(screen.getByRole('button', { name: 'Token erstellen' }));
    const value = await screen.findByRole('textbox', { name: 'Neues Token' });
    expect(value).toHaveValue(SECRET);
    const mint = calls.find((c) => c.action === 'mint_api_token');
    expect(mint?.input.label).toBe('Claude Desktop');
    expect(mint?.input.expiresInDays).toBe(30);
    expect(typeof mint?.input.idempotencyKey).toBe('string');
    // The list row is there, without the secret.
    await screen.findByText('Claude Desktop', { selector: '.setting-row-label' });
    await userEvent.click(screen.getByRole('button', { name: /Schliessen|Close/ }));
    expect(screen.queryByDisplayValue(SECRET)).toBeNull();
  });

  it('revokes only after the confirm', async () => {
    const { calls } = world(true, [
      { id: 'tok9', label: 'Skript', createdAt: '2026-12-01T10:00:00.000Z', expiresAt: '2027-12-01T10:00:00.000Z', lastUsedAt: null, state: 'active' },
    ]);
    await userEvent.click(await screen.findByRole('button', { name: /Widerrufen/ }));
    expect(calls.some((c) => c.action === 'revoke_api_token')).toBe(false);
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Widerrufen' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'revoke_api_token')?.input.tokenId).toBe('tok9'));
    await waitFor(() => expect(screen.queryByText('Skript')).toBeNull());
  });

  it('renders nothing on a local install', async () => {
    const { calls, view } = world(false);
    expect(view.container.textContent).toBe('');
    expect(calls).toHaveLength(0);
  });
});
