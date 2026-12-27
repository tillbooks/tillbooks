/** Non-author probes on «Zugriff C» in the Studio (US-A24.88, US-A24.89). A test named DEFECT asserts what should be and is red today, marked `it.fails`. Invented data. */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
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

type Handler = (input: Record<string, unknown>) => RestResponse;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const person = (n: number, displayName: string, role: string, status = 'active') => ({
  memberId: `m${n}`, userId: `u${n}`, email: `${displayName.split(' ')[0]?.toLowerCase()}@muster.example`, displayName, actorId: null, role, status,
  invitedAt: '2026-01-15T00:00:00.000Z', acceptedAt: status === 'pending' ? null : '2026-01-15T00:00:00.000Z', lastActiveAt: null,
});
const PEOPLE = [person(1, 'Chefin Muster', 'owner'), person(2, 'Anna Keller', 'role_v'), person(3, 'Beat Roth', 'role_v', 'suspended'), person(4, 'Carla Wyss', 'role_l')];
const role = (id: string, name: string, capabilities: readonly string[], memberCount: number, isFixed = false) => ({
  id, name, isBuiltin: isFixed, isFixed, capabilities, archived: false, memberCount, areas: readAreas(new Set(capabilities) as ReadonlySet<Capability>),
});
const ROLES = [role('owner', 'owner', CAPABILITY_IDS, 1, true), role('role_v', 'Verkauf', ['read_sales', 'pay', 'send'], 2), role('role_l', 'Lager', ['read_master_data'], 1)];
const whoami = (capabilities: readonly string[]) =>
  ok({ actor: 'member:u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities, identitySource: 'served_subject', subject: 'chefin@muster.example' });

const PLAN = {
  memberId: 'm2', roleId: 'role_v', met: false,
  today: [{ capability: 'issue', holds: false }, { capability: 'pay', holds: true }],
  proposals: [
    { kind: 'new_role', roleId: 'role_v', give: ['issue'], take: ['pay'], areas: [], people: 1, action: 'copy_role', input: { fromRoleId: 'role_v', rights: { give: ['issue'], take: ['pay'] }, memberId: 'm2' } },
    { kind: 'change', roleId: 'role_v', give: ['issue'], take: ['pay'], areas: [{ area: 'verkauf', from: 'lesen', to: 'bearbeiten' }], people: 2, action: 'set_role_area', input: { roleId: 'role_v', rights: { give: ['issue'], take: ['pay'] } } },
    { kind: 'role', roleId: 'role_l', give: [], take: ['pay', 'read_sales', 'send'], areas: [], people: 1, refused: 'owner_only', action: 'set_role', input: { memberId: 'm2', role: 'role_l' } },
  ],
};
const NEED = 'Anna Keller soll Belege erstellen und ausstellen, aber nicht Zahlungen erfassen';

async function open(more: Record<string, Handler | RestResponse> = {}, on: 'on' | 'off' = 'on') {
  const calls: [string, Record<string, unknown>][] = [];
  const canned: Record<string, Handler | RestResponse> = {
    whoami: whoami(CAPABILITY_IDS),
    list_members: ok({ members: PEOPLE }),
    list_roles: ok({ roles: ROLES, areas: AREA_TABLE, templates: [] }),
    list_actions: ok({ enabled: false, actions: [{ id: 'po_send', capabilities: ['send'] }] }),
    plan_access_need: ok(PLAN),
    ...more,
  };
  const prefs = new PrefsStore(null, null, { useCache: false });
  await prefs.set('admin.ask_field', on);
  render(
    <TillClientProvider
      client={new TillClient(async (action, input) => {
        calls.push([action, input]);
        const entry = canned[action];
        return entry === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : typeof entry === 'function' ? entry(input) : entry;
      })}
    >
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
  await screen.findByText('Anna Keller');
  const sent = (action: string) => calls.filter(([a]) => a === action).map(([, { workspaceId: _w, idempotencyKey: _k, ...input }]) => input);
  return { user: userEvent.setup(), sent };
}
const field = () => screen.getByRole('combobox', { name: de.members.ask.label });

describe('the way back of a need, while the pairs refuse it (spec US-A24.88: no «Rückgängig» there)', () => {
  const apply = async (area: Record<string, unknown>) => {
    const { user } = await open({ set_role_area: ok({ roleId: 'role_v', changed: true, given: ['issue'], taken: ['pay'], ...area }) });
    await user.type(field(), NEED);
    await user.click(await screen.findByRole('button', { name: /^Anwenden: Rolle Verkauf/ }));
    await screen.findByText(`Verkauf: ${NEED}, gilt für 2 Personen`);
  };
  it('CONTROL: without a pair there is one', async () => {
    await apply({});
    expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeInTheDocument();
  });
  it('REPAIRED C-2: `noWayBack` of set_role_area is not read by applyNeed, so a way back is offered that the engine refuses', async () => {
    await apply({ noWayBack: ['pay+issue'] });
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });
});
