/** Non-author probes, round 2 of «Zugriff A» in the Studio: the way back of «Speichern» and the marks of «Gibt frei». Invented data. */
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
const line = (name: string) => screen.getAllByRole('row').find((r) => r.textContent?.includes(name)) as HTMLElement;

const cells = (name: string) => within(line(name)).getAllByRole('cell').map((c) => c.textContent);

describe('«Gibt frei»', () => {
  it('HELD: whole areas plain, a part marked, everything as «alles», everything but one right named again', async () => {
    const all = CAPABILITY_IDS;
    await rolesTab([
      role('role_1', 'Ganz Muster', all),
      role('role_2', 'Fast Muster', all.filter((c) => c !== 'dun')),
      role('role_3', 'Zahlen Muster', ['read_sales', 'pay', 'issue']),
      role('role_4', 'Lesen Muster', ['read_books', 'manage_members', 'export']),
    ]);
    const verkauf = de.members.roles.approvesPart.replace('{area}', de.members.areaName.verkauf);
    expect(cells('Ganz Muster')).toContain(de.members.roles.approvesAll);
    expect(cells('Fast Muster').some((c) => c?.startsWith(verkauf))).toBe(true);
    expect(cells('Zahlen Muster')).toContain(`${verkauf}, ${de.members.areaName.zahlungen}`);
    expect(cells('Lesen Muster').join()).not.toContain(de.members.areaName.buchhaltung);
  });
});

describe('«Speichern» (admin.role_save = button)', () => {
  it('HELD: one act, and «Rückgängig» sends exactly what the answer named, the four lists swapped', async () => {
    const prefs = new PrefsStore(null, null, { useCache: false });
    prefs.seed('admin.role_save', 'button');
    const area = vi.fn((i: Record<string, unknown>) => {
      const r = i.rights as Record<'give' | 'take' | 'block' | 'unblock', string[]>;
      return ok({ roleId: 'role_1', changed: true, given: r.give, taken: r.take, blocked: r.block, unblocked: r.unblock, areas: [] });
    });
    await rolesTab([], {
      list_roles: () => ok({ roles: [role('role_1', 'Buchen Muster', ['read_books', 'post'])], registry: [], areas: AREA_TABLE, templates: [] }),
      list_actions: (i) => ok({ enabled: true, ...(i.roleId === undefined ? {} : { blocked: [] }), actions: [{ id: 'journal_reverse', capabilities: ['post'], area: 'buchhaltung' }] }),
      set_role_area: area,
    }, prefs);
    await userEvent.click(screen.getByRole('button', { name: new RegExp('Buchen Muster') }));
    const B = de.members.areaName.buchhaltung;
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${B}`) }));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0] as string) }));
    const list = await screen.findByRole('list', { name: de.members.roles.actions });
    await userEvent.click(within(list).getAllByRole('checkbox')[0] as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.save }));
    await waitFor(() => expect(area).toHaveBeenCalledOnce());
    expect(area.mock.calls[0]?.[0]).toMatchObject({ roleId: 'role_1', rights: { give: [], take: [], block: ['journal_reverse'], unblock: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(area).toHaveBeenCalledTimes(2));
    expect(area.mock.calls[1]?.[0]).toMatchObject({ roleId: 'role_1', rights: { give: [], take: [], block: [], unblock: ['journal_reverse'] } });
  });
});
