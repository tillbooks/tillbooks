/**
 * The question field on the page Zugriff (US-A24.89): the answer to «Wer darf …?», the answer to a need, and what each
 * button sends. The engine's own table of words is used; the plan is a canned `plan_access_need` in its shape.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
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
const names = () => PEOPLE.map((p) => p.displayName).filter((n) => screen.queryByText(n) !== null);

describe('the question field', () => {
  it('is off by default: the page has its search and no field', async () => {
    await open({}, 'off');
    expect(screen.queryByRole('combobox', { name: de.members.ask.label })).toBeNull();
    expect(screen.getByRole('button', { name: de.members.searchPeople })).toBeInTheDocument();
  });

  it('answers «Wer darf» with those who may now, the roles it comes from, and the others one press away', async () => {
    const { user } = await open();
    await user.click(field());
    const line = screen.getByRole('option', { name: /^Zahlungen erfassen/ });
    // A paused person holds nothing: the owner and Anna.
    expect(line).toHaveTextContent('2');
    await user.click(line);
    expect(field()).toHaveValue('Wer darf Zahlungen erfassen?');
    const answer = within(screen.getByRole('region', { name: 'Zahlungen erfassen' }));
    expect(names()).toEqual(['Chefin Muster', 'Anna Keller']);
    expect(answer.getByText('in 2 Rollen')).toBeInTheDocument();
    expect(answer.getByRole('button', { name: 'Verkauf' })).toBeInTheDocument();
    expect(answer.getByText(de.members.ask.fixed)).toBeInTheDocument();
    await user.click(answer.getByRole('radio', { name: /dürfen nicht/ }));
    expect(names()).toEqual(['Beat Roth', 'Carla Wyss']);
    // Giving a paused person a right would change nothing today.
    expect(answer.getAllByRole('button', { name: /geben$/ })).toHaveLength(1);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it('«entziehen» asks for the need, and changes nothing by itself', async () => {
    const { user, sent } = await open();
    await user.type(field(), 'Wer darf Zahlungen erfassen');
    await user.click(await screen.findByRole('button', { name: 'Anna Keller: Zahlungen erfassen entziehen' }));
    expect(field()).toHaveValue('Anna Keller soll nicht Zahlungen erfassen');
    await waitFor(() => expect(sent('plan_access_need')).toEqual([{ memberId: 'm2', may: [], mayNot: ['pay'] }]));
    expect(sent('set_role_area')).toEqual([]);
  });

  it('a need is typed with the keyboard, line by line', async () => {
    const { user, sent } = await open();
    await user.click(field());
    await user.keyboard('anna{ArrowDown}{Enter}');
    expect(field()).toHaveValue('Anna Keller soll ');
    await user.keyboard('ausstellen{ArrowDown}{Enter}');
    expect(field()).toHaveValue('Anna Keller soll Belege erstellen und ausstellen');
    await user.keyboard(', aber nicht zahlungen erf{ArrowDown}{Enter}');
    expect(field()).toHaveValue(NEED);
    await waitFor(() => expect(sent('plan_access_need').at(-1)).toEqual({ memberId: 'm2', may: ['issue'], mayNot: ['pay'] }));
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{Escape}');
    expect(field()).toHaveValue('');
    expect(names()).toHaveLength(4);
  });

  it('says today, every way with its effect and its people, and why a way is closed', async () => {
    const { user } = await open();
    await user.type(field(), NEED);
    const answer = within(await screen.findByRole('region', { name: NEED }));
    expect(await answer.findByText('Neue Rolle «Verkauf 2» aus Verkauf')).toBeInTheDocument();
    expect(answer.getByText('Rolle Verkauf: Verkauf von lesen auf bearbeiten')).toBeInTheDocument();
    expect(answer.getByText('2 Personen')).toBeInTheDocument();
    expect(answer.getByText(de.members.ask.refused.owner_only)).toBeInTheDocument();
    expect(answer.getAllByRole('button', { name: /^Anwenden/ })).toHaveLength(2);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it('a conflict the person has today stays, one the change brings is new, and the list says who may already', async () => {
    const proposals = [{ ...PLAN.proposals[0], conflicts: ['pay+send', 'issue+pay'] }];
    const { user } = await open({ list_members: ok({ members: PEOPLE.map((p) => (p.memberId === 'm2' ? { ...p, conflicts: ['pay+send'] } : p)) }), plan_access_need: ok({ ...PLAN, proposals }) });
    await user.type(field(), 'Anna Keller soll Zahlungen erf');
    expect(screen.getByRole('option', { name: /darf schon$/ })).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), NEED);
    const row = (await screen.findByText('Neue Rolle «Verkauf 2» aus Verkauf')).closest('tr') as HTMLElement;
    const said = [...row.querySelectorAll('.members-need__conflict')].map((c) => c.textContent?.split(' ')[0]);
    expect(said).toEqual(['Bleibt:', 'Neu:']);
  });

  it('a new role for one person is one call, and its way back is two', async () => {
    const { user, sent } = await open({
      copy_role: ok({ roleId: 'role_n', memberId: 'm2', before: { memberId: 'm2', role: 'role_v' } }),
      set_role: ok(),
      archive_role: ok(),
    });
    await user.type(field(), NEED);
    await user.click(await screen.findByRole('button', { name: /^Anwenden: Neue Rolle/ }));
    await waitFor(() => expect(sent('copy_role')).toEqual([{ fromRoleId: 'role_v', rights: { give: ['issue'], take: ['pay'] }, memberId: 'm2', name: 'Verkauf 2' }]));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent('archive_role')).toEqual([{ roleId: 'role_n' }]));
    expect(sent('set_role')).toEqual([{ memberId: 'm2', role: 'role_v' }]);
  });

  it('a change of the role is taken back with what really moved', async () => {
    const moved = vi.fn<Handler>(() => ok({ given: ['issue'], taken: ['pay'] }));
    const { user, sent } = await open({ set_role_area: moved });
    await user.type(field(), NEED);
    await user.click(await screen.findByRole('button', { name: /^Anwenden: Rolle Verkauf/ }));
    expect(await screen.findByText(`Verkauf: ${NEED}, gilt für 2 Personen`)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent('set_role_area').at(-1)).toEqual({ roleId: 'role_v', rights: { give: ['pay'], take: ['issue'] } }));
  });

  it('any other line searches the people, and somebody who may only look is offered no need', async () => {
    const { user } = await open();
    await user.type(field(), 'carla');
    await waitFor(() => expect(names()).toEqual(['Carla Wyss']));
    await user.clear(field());
    expect(names()).toHaveLength(4);
  });

  it('somebody who may only look asks who may, and changes nothing', async () => {
    const { user } = await open({ whoami: whoami(['read_members']) });
    await user.click(field());
    expect(screen.queryByText(de.members.ask.group.someone)).toBeNull();
    await user.click(screen.getByRole('option', { name: /^Zahlungen erfassen/ }));
    expect(screen.queryByRole('button', { name: /entziehen$/ })).toBeNull();
    await user.clear(field());
    await user.type(field(), NEED);
    expect(screen.queryByRole('region', { name: NEED })).toBeNull();
  });
});
