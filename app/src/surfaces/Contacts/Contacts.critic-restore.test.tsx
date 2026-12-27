/** Independent look at C00 US-C00.10 defect 4: who is offered «Wiederherstellen», and that a refusal is shown. Invented data. */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP } from '../../lib/capabilities';
import Contacts from './index';

const transport: Transport = async (action) => {
  if (action === 'list_contacts') return { status: 200, body: { ok: true, contacts: [{ id: 'k9', name: 'Alte Beispiel AG', partyRole: 'customer', archived: true }] } };
  if (action === 'unarchive_contact') return { status: 403, body: { ok: false, error: 'permission_denied', capability: 'manage_master_data' } };
  return { status: 404, body: { ok: false, error: 'unknown_action' } };
};

function show(held: readonly string[]) {
  const whoami = { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer' as const, capabilities: [...held] };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={{ whoami, can: (c) => held.includes(c), refresh: () => undefined }}>
            <MemoryRouter>
              <Contacts />
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Kontakte, the way back of an archived contact', () => {
  it('without the right there is no menu at all', async () => {
    show(['read_master_data']);
    await screen.findByText('Alte Beispiel AG');
    expect(screen.queryByRole('button', { name: /Weitere Aktionen/ })).toBeNull();
  });

  it('a refusal is shown, and the contact stays marked archived', async () => {
    show([CAP.manageMasterData]);
    const row = (await screen.findByText('Alte Beispiel AG')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: /Weitere Aktionen/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Wiederherstellen' }));
    expect((await screen.findByRole('alert')).textContent?.length).toBeGreaterThan(5);
    expect(screen.getByText('Archiviert')).toBeTruthy();
  });
});
