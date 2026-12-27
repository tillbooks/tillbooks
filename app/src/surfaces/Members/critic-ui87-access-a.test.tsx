/** Non-author probes of «Zugriff A» in the Studio. RED names a finding, HELD what was attacked and stood. Invented data. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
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
import { BUILTIN_ROLE_DEFAULTS, CAPABILITY_IDS } from '../../../../src/core/access/capabilities.js';
import type { Capability } from '../../../../src/core/access/capabilities.js';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string): RestResponse => ({ status: 422, body: { ok: false, error } });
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
const line = (name: string) => screen.getAllByRole('row').find((r) => r.textContent?.includes(name)) as HTMLElement;

describe('«Gibt frei» in the list of roles', () => {
  it('RED M2: the shipped role Agent issues and duns invoices, and its line names Verkauf', async () => {
    const rights = BUILTIN_ROLE_DEFAULTS.get('agent') as readonly string[];
    expect(rights).toEqual(expect.arrayContaining(['issue', 'dun']));
    await rolesTab([role('agent', 'agent', rights, true)]);
    expect(line(de.members.role.agent).textContent).toContain(de.members.areaName.verkauf);
  });
  it('RED M2: a role that holds nothing but the right to pay does not read as one that approves nothing', async () => {
    await rolesTab([role('role_1', 'Zahlen Muster', ['pay']), role('role_2', 'Leer Muster', [])]);
    expect(line('Zahlen Muster').textContent?.replaceAll('Zahlen Muster', '')).not.toBe(line('Leer Muster').textContent?.replaceAll('Leer Muster', ''));
  });
});

describe('«Speichern» (admin.role_save = button)', () => {
  it('REPAIRED M3: rights and a blocked activity go in one act; a refusal stores neither and keeps what was collected', async () => {
    const prefs = new PrefsStore(null, null, { useCache: false });
    prefs.seed('admin.role_save', 'button');
    const area = vi.fn((_: Record<string, unknown>) => no('owner_only'));
    const blocks = vi.fn(() => no('owner_only'));
    await rolesTab([], {
      list_roles: () => ok({ roles: [role('role_1', 'Buchen Muster', ['read_books', 'post'])], registry: [], areas: AREA_TABLE, templates: [] }),
      list_actions: (i) => ok({ enabled: true, ...(i.roleId === undefined ? {} : { blocked: ['journal_reverse'] }), actions: [{ id: 'journal_reverse', capabilities: ['post'], area: 'buchhaltung' }] }),
      set_role_area: area,
      set_role_action_rights: blocks,
    }, prefs);
    await userEvent.click(screen.getByRole('button', { name: new RegExp('Buchen Muster') }));
    const B = de.members.areaName.buchhaltung;
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${B}: `) }));
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: de.members.step.verwalten }));
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${B}: `) }));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0] as string) }));
    const list = await screen.findByRole('list', { name: de.members.roles.actions });
    await userEvent.click(within(list).getAllByRole('checkbox')[0] as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.save }));
    await screen.findByRole('alert');
    expect(area).toHaveBeenCalledOnce();
    expect(area.mock.calls[0]?.[0]).toMatchObject({ rights: { give: ['manage_chart'], take: [], block: [], unblock: ['journal_reverse'] } });
    expect(blocks).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: de.members.roles.save })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });
});
