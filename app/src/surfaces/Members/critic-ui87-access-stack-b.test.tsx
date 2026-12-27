/** Non-author probes on «Zugriff B», the comparison with «Speichern» (US-A24.90): a draft and a role somebody else changes meanwhile. Invented data. */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { AREA_TABLE, readAreas } from '../../../../src/core/access/areaWords.js';
import { CAPABILITY_IDS, type Capability } from '../../../../src/core/access/capabilities.js';
import Members from './index';
import de from './messages.de-CH.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const c = de.members.compare;
const role = (id: string, name: string, capabilities: readonly string[], more: Record<string, unknown> = {}) => ({
  id, name, isBuiltin: false, isFixed: false, capabilities, archived: false, memberCount: 1, areas: readAreas(new Set(capabilities) as ReadonlySet<Capability>), ...more,
});
const OWNER = role('owner', 'owner', CAPABILITY_IDS, { isBuiltin: true, isFixed: true });

it('the probe file reads the words it needs', () => expect(c.aria).not.toBe(''));

describe('a draft in the comparison, while somebody else withdraws a right from that role', () => {
  async function run() {
    /** What the engine holds: Beat takes «pay» from Verkauf while Anna's draft of Verkauf waits. */
    const held: Record<string, string[]> = { role_v: ['read_sales', 'send', 'read_bank', 'pay'], role_l: ['read_sales', 'read_master_data'] };
    const sent: Record<string, unknown>[] = [];
    const client = new TillClient(async (action, input) => {
      if (action === 'whoami') return ok({ actor: 'member:u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: CAPABILITY_IDS });
      if (action === 'list_members') return ok({ members: [] });
      if (action === 'list_roles') return ok({ roles: [OWNER, role('role_v', 'Verkauf', held['role_v'] as string[]), role('role_l', 'Lager', held['role_l'] as string[])], areas: AREA_TABLE, templates: [] });
      if (action === 'list_actions') return ok({ enabled: false, blocked: [], actions: [] });
      if (action === 'set_role_area') {
        sent.push(input);
        const { give, take } = input['rights'] as { give: string[]; take: string[] };
        const id = input['roleId'] as string;
        held[id] = [...(held[id] as string[]).filter((r) => !take.includes(r)), ...give];
        return ok({ given: give, taken: take });
      }
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    });
    const store = new PrefsStore(null, null, { useCache: false });
    for (const [k, v] of Object.entries({ 'admin.roles_view': 'compare', 'admin.role_save': 'button', 'admin.compare_roles': ['role_v', 'role_l'] })) await store.set(k, v as never);
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesProvider>
              <PrefsProvider store={store}>
                <MemoryRouter>
                  <Members />
                </MemoryRouter>
              </PrefsProvider>
            </CapabilitiesProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByRole('tab', { name: /^Rollen/ }));
    const grid = () => screen.getByRole('table', { name: c.aria });
    for (const name of ['Verkauf', 'Lager']) {
      await userEvent.click(within(grid()).getByRole('button', { name: new RegExp(`^${de.members.areaName.verkauf}, ${name}:`) }));
      await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.kein }));
    }
    const bar = (name: string) => screen.getByRole('group', { name: `${name}: ${de.members.roles.pendingAria}` });
    held['role_v'] = (held['role_v'] as string[]).filter((r) => r !== 'pay');
    // Saving the other column reads the roles again.
    await userEvent.click(within(bar('Lager')).getByRole('button', { name: de.members.roles.save }));
    await waitFor(() => expect(screen.getAllByRole('group', { name: new RegExp(de.members.roles.pendingAria) })).toHaveLength(1));
    await userEvent.click(within(bar('Verkauf')).getByRole('button', { name: de.members.roles.save }));
    await waitFor(() => expect(sent).toHaveLength(2));
    return sent[1] as { roleId: string; rights: { give: string[]; take: string[] } };
  }
  it('REPAIRED B-1: «Speichern» sends the difference to the roles as read again, so it gives «pay» back', async () => {
    const second = await run();
    expect(second.roleId).toBe('role_v');
    expect(second.rights.give).toEqual([]);
  });
});
