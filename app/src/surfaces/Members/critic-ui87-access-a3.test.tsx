/** Non-author probes, round 3 of «Zugriff A» in the Studio: one activity at once. Invented data. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import Members from './index';
import de from './messages.de-CH.json';
import { AREA_TABLE, readAreas } from '../../../../src/core/access/areaWords.js';
import { CAPABILITY_IDS } from '../../../../src/core/access/capabilities.js';
import type { Capability } from '../../../../src/core/access/capabilities.js';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const role = (id: string, name: string, capabilities: readonly string[], builtin = false) => ({
  id, name, isBuiltin: builtin, isFixed: false, capabilities, archived: false, memberCount: 0, areas: readAreas(capabilities as Capability[]),
});

async function rolesTab(roles: readonly unknown[], more: Record<string, (i: Record<string, unknown>) => RestResponse> = {}, prefs = new PrefsStore(null, null, { useCache: false })) {
  const canned: Record<string, (i: Record<string, unknown>) => RestResponse> = {
    whoami: () => ok({ actor: 'studio', provisioned: true, isMember: true, memberId: 'member_1', userId: 'user_1', role: 'owner', capabilities: CAPABILITY_IDS }),
    list_members: () => ok({ members: [{ memberId: 'member_1', userId: 'user_1', email: null, displayName: null, actorId: 'studio', role: 'owner', status: 'active', invitedAt: '2026-01-15T00:00:00.000Z', acceptedAt: '2026-01-15T00:00:00.000Z' }] }),
    list_roles: () => ok({ roles, registry: CAPABILITY_IDS.map((id) => ({ id, group: 'money' })), areas: AREA_TABLE, templates: [] }),
    ...more,
  };
  const transport: Transport = async (action, input) => canned[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <PrefsProvider store={prefs}>
              <MemoryRouter>
                <Members />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await screen.findAllByRole('row');
  await userEvent.click(screen.getByRole('tab', { name: new RegExp(`^${de.members.tab.roles}`) }));
  await screen.findByRole('table', { name: de.members.roles.aria });
}

describe('«Sofort»: one activity', () => {
  it('HELD: only the moved activity is sent. R3-3, repaired: what somebody else had blocked already has no «Rückgängig» here', async () => {
    const area = vi.fn((_: Record<string, unknown>) => ok({ roleId: 'role_1', changed: false, given: [], taken: [], blocked: [], unblocked: [], areas: [] }));
    await rolesTab([role('role_1', 'Buchen Muster', ['read_books', 'post'])], {
      list_actions: (i) => ok({ enabled: true, ...(i.roleId === undefined ? {} : { blocked: ['post_entry'] }), actions: ['journal_reverse', 'post_entry'].map((id) => ({ id, capabilities: ['post'], area: 'buchhaltung' })) }),
      set_role_area: area,
    });
    await userEvent.click(screen.getByRole('button', { name: new RegExp('Buchen Muster') }));
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${de.members.areaName.buchhaltung}`) }));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0] as string) }));
    const list = await screen.findByRole('list', { name: de.members.roles.actions });
    await userEvent.click(within(list).getAllByRole('checkbox').find((x) => (x as HTMLInputElement).checked) as HTMLElement);
    await waitFor(() => expect(area).toHaveBeenCalledOnce());
    expect(area.mock.calls[0]?.[0]).toMatchObject({ rights: { block: ['journal_reverse'], unblock: [] } });
    expect(await screen.findByText(/^Buchen Muster: /)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });
});
