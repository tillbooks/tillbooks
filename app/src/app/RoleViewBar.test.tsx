import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClient, type RestResponse } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { readSeenMenu, rememberMenu } from '../lib/menu-memory';
import { ROLE_VIEW_KEY, currentRoleView, roleViewDoor, startRoleView } from '../lib/role-view';
import { RoleViewBar } from './RoleViewBar';
import { WorkspaceProvider } from './workspace';

const ROLES = [
  { id: 'owner', name: 'owner' },
  { id: 'bookkeeper', name: 'bookkeeper' },
  { id: 'role_1', name: 'Kasse Muster' },
];
const load = vi.fn();
const door = roleViewDoor.load;

function bar(answer: (action: string, input: Record<string, unknown>) => RestResponse = () => ({ status: 200, body: { ok: true, roles: ROLES } })) {
  const calls: [string, Record<string, unknown>][] = [];
  const client = new TillClient(async (action, input) => {
    calls.push([action, input]);
    return answer(action, input);
  });
  render(
    <I18nProvider>
      <MemoryRouter>
        <TillClientProvider client={client}>
          <WorkspaceProvider initialId="ws_1">
            <RoleViewBar />
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  return { client, calls };
}

beforeEach(() => {
  load.mockReset();
  roleViewDoor.load = load;
  window.sessionStorage.clear();
  window.localStorage.clear();
});
afterEach(() => {
  roleViewDoor.load = door;
  window.sessionStorage.clear();
});
const viewing = (roleId = 'role_1', workspaceId = 'ws_1') => window.sessionStorage.setItem(ROLE_VIEW_KEY, JSON.stringify({ workspaceId, roleId, from: '/zugriff?tab=roles' }));

describe('the eye on a role (US-A24.32)', () => {
  it('says whose view this is, that it is one, and leads back where the person came from', async () => {
    viewing();
    const { calls } = bar();
    expect(await screen.findByRole('combobox', { name: 'Rolle' })).toHaveTextContent('Kasse Muster');
    expect(screen.getByText('Nur Ansicht')).toBeInTheDocument();
    expect(calls).toEqual([['list_roles', { workspaceId: 'ws_1' }]]);
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht verlassen' }));
    expect(currentRoleView()).toBeNull();
    expect(load).toHaveBeenCalledExactlyOnceWith('/zugriff?tab=roles');
  });

  it('another role is another full load, and the way back stays the first one', async () => {
    viewing();
    bar();
    const role = await screen.findByRole('combobox', { name: 'Rolle' });
    await waitFor(() => expect(role).toHaveTextContent('Kasse Muster'));
    await userEvent.click(role);
    await userEvent.click(await screen.findByRole('option', { name: 'Buchhaltung' }));
    expect(currentRoleView()).toEqual({ workspaceId: 'ws_1', roleId: 'bookkeeper', from: '/zugriff?tab=roles' });
    expect(load).toHaveBeenCalledOnce();
  });

  it('every call of the tab carries the role and its company, whatever it names', async () => {
    viewing();
    const sent: Record<string, unknown>[] = [];
    const client = new TillClient(async (_a, input) => {
      sent.push(input);
      return { status: 200, body: { ok: true } };
    });
    await client.call('list_accounts', { workspaceId: 'ws_1' });
    await client.call('list_accounts', { workspaceId: 'ws_2' });
    await client.call('list_workspaces');
    const view = { asRole: 'role_1', asRoleIn: 'ws_1' };
    expect(sent).toEqual([{ workspaceId: 'ws_1', ...view }, { workspaceId: 'ws_2', ...view }, view]);
    window.sessionStorage.clear();
    await client.call('list_accounts', { workspaceId: 'ws_1' });
    expect(sent.at(-1)).toEqual({ workspaceId: 'ws_1' });
  });

  it('shows nothing without a view, and another company ends it', () => {
    bar();
    expect(screen.queryByText('Nur Ansicht')).toBeNull();
    viewing('role_1', 'ws_2');
    const load = vi.spyOn(roleViewDoor, 'load').mockImplementation(() => {});
    bar();
    expect(screen.queryByText('Nur Ansicht')).toBeNull();
    expect(load).toHaveBeenCalledWith('/');
    expect(currentRoleView()).toBeNull();
  });

  it('a role archived meanwhile, or the setting switched off, ends the view', async () => {
    viewing('role_gone');
    bar();
    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(currentRoleView()).toBeNull();
    viewing();
    const client = new TillClient(async () => ({ status: 422, body: { ok: false, error: 'preview_off' } }));
    await client.call('whoami', { workspaceId: 'ws_1' });
    expect(currentRoleView()).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('the menu this computer remembers is neither shown in a view nor written by one', () => {
    rememberMenu('ws_1', { who: 'user_1', rights: ['read_books', 'manage_members'] });
    viewing();
    expect(readSeenMenu('ws_1')).toBeNull();
    rememberMenu('ws_1', { who: 'user_1', rights: ['tasks.read'] });
    window.sessionStorage.clear();
    expect(readSeenMenu('ws_1')?.rights).toEqual(['read_books', 'manage_members']);
  });

  it('a malformed or foreign entry is no view, and the way back stays inside the Studio', () => {
    for (const raw of ['', '{', '[]', '{"workspaceId":"ws_1"}', '{"workspaceId":"","roleId":"x"}']) {
      window.sessionStorage.setItem(ROLE_VIEW_KEY, raw);
      expect(currentRoleView()).toBeNull();
    }
    window.sessionStorage.setItem(ROLE_VIEW_KEY, JSON.stringify({ workspaceId: 'ws_1', roleId: 'viewer', from: '//muster.example/x' }));
    expect(currentRoleView()?.from).toBe('/');
    window.sessionStorage.clear();
    startRoleView('ws_1', 'viewer');
    expect(load).toHaveBeenLastCalledWith('/');
  });
});
