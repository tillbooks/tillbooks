/**
 * The roles side by side (US-A24.90): which roles stand there, what «nur Unterschiede» keeps, what a cell sends, the ways
 * out of a conflict. The engine's own table of words is used.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { MOST_ROLES, rolesThatFit, rolesToCompare } from './RolesCompare';
import type { RoleDto } from './roleModel';
import de from './messages.de-CH.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const c = de.members.compare;

const role = (id: string, name: string, capabilities: readonly string[], memberCount: number, more: Partial<RoleDto> = {}): RoleDto => ({
  id, name, isBuiltin: false, isFixed: false, capabilities, archived: false, memberCount, areas: readAreas(new Set(capabilities) as ReadonlySet<Capability>), ...more,
});
const OWNER = role('owner', 'owner', CAPABILITY_IDS, 1, { isBuiltin: true, isFixed: true });
const SALES = role('role_v', 'Verkauf', ['read_sales', 'issue', 'send'], 4);
const STORE = role('role_l', 'Lager', ['read_sales', 'read_master_data'], 2);
const BUY = role('role_e', 'Einkauf', ['read_sales', 'read_master_data', 'manage_master_data', 'read_bank', 'pay'], 1);
const TILL = role('role_k', 'Kasse', ['read_sales'], 0);
const PAIR = 'manage_master_data+pay';
const ROLES = [OWNER, SALES, STORE, BUY, TILL];

async function open({ roles = ROLES, prefs = {}, canned = {}, actionRights = false }: { roles?: RoleDto[]; prefs?: Record<string, unknown>; canned?: Record<string, RestResponse>; actionRights?: boolean } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const answers: Record<string, RestResponse> = {
    whoami: ok({ actor: 'member:u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: CAPABILITY_IDS, identitySource: 'served_subject', subject: 'chefin@muster.example' }),
    list_members: ok({ members: [] }),
    list_roles: ok({ roles, areas: AREA_TABLE, templates: [] }),
    list_actions: ok({ enabled: actionRights, blocked: [], actions: [] }),
    set_role_area: ok({ given: [], taken: ['send'] }),
    ...canned,
  };
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries({ 'admin.roles_view': 'compare', ...prefs })) await store.set(key, value as never);
  const view = render(
    <TillClientProvider
      client={new TillClient(async (action, input) => {
        calls.push([action, input]);
        return answers[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
      })}
    >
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
  const sent = (action: string) => calls.filter(([a]) => a === action).map(([, input]) => input);
  return { ...view, store, sent };
}
const grid = () => screen.getByRole('table', { name: c.aria });
const heads = () => within(grid()).getAllByRole('columnheader').slice(1).map((h) => h.textContent);
const areas = () => within(grid()).getAllByRole('rowheader').map((h) => h.textContent);
const cell = (area: string, name: string) => within(grid()).getByRole('button', { name: new RegExp(`^${area}, ${name}:`) });

afterEach(() => vi.unstubAllGlobals());

describe('which roles stand side by side', () => {
  it('until somebody chooses: the three most people have, a conflict first, never the owner', () => {
    expect(rolesToCompare([], ROLES)).toEqual(['role_v', 'role_l', 'role_e']);
    expect(rolesToCompare([], [OWNER, SALES, STORE, { ...TILL, conflicts: [PAIR] }])).toEqual(['role_k', 'role_v', 'role_l']);
  });
  it('a choice stands as it was made; a role that is gone falls out', () => {
    expect(rolesToCompare(['role_k', 'role_gone', 7, 'role_v'], ROLES)).toEqual(['role_k', 'role_v']);
    expect(rolesToCompare(['role_gone'], ROLES)).toEqual(['role_v', 'role_l', 'role_e']);
  });
  it('as many as have room, two at least', () => {
    expect([358, 900, 1228, 3000].map(rolesThatFit)).toEqual([2, 3, 5, MOST_ROLES]);
  });
});

describe('the comparison', () => {
  it('one line per area, one column per role, and the list is one click away', async () => {
    const { store, container } = await open();
    expect(heads()).toEqual(['Verkauf', 'Lager', 'Einkauf']);
    expect(areas()).toHaveLength(AREA_TABLE.length);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole('radio', { name: c.list }));
    expect(screen.queryByRole('table', { name: c.aria })).toBeNull();
    expect(store.value('admin.roles_view')).toBe('list');
  });

  it('«nur Unterschiede» keeps the areas that read differently, and says when there is none', async () => {
    await open({ prefs: { 'admin.compare_roles': ['role_l', 'role_k'] } });
    await userEvent.click(screen.getByRole('radio', { name: c.differences }));
    const differ = AREA_TABLE.filter((_, i) => {
      const [x, y] = [STORE.areas?.[i], TILL.areas?.[i]];
      return x?.word !== y?.word || x?.export !== y?.export || x?.verwalten !== y?.verwalten;
    }).map((e) => (de.members.areaName as Record<string, string>)[e.id]);
    expect(differ).toContain(de.members.areaName.stammdaten);
    expect(differ.length).toBeLessThan(AREA_TABLE.length);
    expect(areas()).toEqual(differ);
    await userEvent.click(screen.getByRole('radio', { name: c.all }));
    expect(areas()).toHaveLength(AREA_TABLE.length);
  });
  it('two roles that both read «teilweise» and hold different rights differ', async () => {
    const [x, y] = [role('role_x', 'Versand', ['read_sales', 'send'], 1), role('role_y', 'Mahnung', ['read_sales', 'dun'], 1)];
    const word = (r: RoleDto) => r.areas?.find((a) => a.area === 'verkauf')?.word;
    expect([word(x), word(y)]).toEqual(['teilweise', 'teilweise']);
    await open({ roles: [OWNER, x, y], prefs: { 'admin.compare_differences': true } });
    expect(areas()).toContain(de.members.areaName.verkauf);
  });
  it('two roles alike have no line, one sentence', async () => {
    await open({ roles: [OWNER, TILL, { ...TILL, id: 'role_k2', name: 'Kasse 2' }], prefs: { 'admin.compare_differences': true } });
    expect(within(grid()).queryAllByRole('rowheader')).toHaveLength(0);
    expect(screen.getByText(c.same)).toBeInTheDocument();
  });

  it('a word chosen in a cell is sent as the word, for that role and area', async () => {
    const { sent } = await open();
    await userEvent.click(cell(de.members.areaName.verkauf, 'Verkauf'));
    await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.lesen }));
    await waitFor(() => expect(sent('set_role_area')).toEqual([expect.objectContaining({ roleId: 'role_v', area: 'verkauf', word: 'lesen' })]));
  });

  it('a fixed role is plain text', async () => {
    await open({ prefs: { 'admin.compare_roles': ['owner', 'role_v'] } });
    expect(within(grid()).queryByRole('button', { name: new RegExp(`, ${de.members.role.owner}:`) })).toBeNull();
    expect(cell(de.members.areaName.verkauf, 'Verkauf')).toBeInTheDocument();
  });

  it('roles are chosen in the head: two at least stay', async () => {
    const { store } = await open({ prefs: { 'admin.compare_roles': ['role_v', 'role_l'] } });
    await userEvent.click(screen.getByRole('button', { name: c.choose }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Verkauf' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Kasse' }));
    await waitFor(() => expect(heads()).toEqual(['Verkauf', 'Lager', 'Kasse']));
    expect(store.value('admin.compare_roles')).toEqual(['role_v', 'role_l', 'role_k']);
  });

  it('on a phone two stand side by side, and a role just ticked is one of them', async () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private readonly on: () => void) {} observe() { this.on(); } disconnect() {} unobserve() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(358);
    try {
      await open({ prefs: { 'admin.compare_roles': ['role_v', 'role_l'] } });
      await userEvent.click(screen.getByRole('button', { name: c.choose }));
      await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Kasse' }));
      await waitFor(() => expect(heads().slice(0, 2)).toEqual(['Verkauf', 'Kasse']));
      expect(screen.getByText(c.chooseOf.replace('{shown}', '2').replace('{all}', '3'))).toBeInTheDocument();
    } finally {
      width.mockRestore();
    }
  });

  it('a click on a role opens it in the list', async () => {
    await open();
    await userEvent.click(within(grid()).getByRole('button', { name: 'Lager' }));
    expect(await screen.findByRole('list', { name: de.members.roles.areas.replace('{role}', 'Lager') })).toBeInTheDocument();
  });

  it('the single activities of a cell open below its line and name the role', async () => {
    const { sent } = await open();
    await userEvent.click(cell(de.members.areaName.verkauf, 'Verkauf'));
    await userEvent.click(screen.getByRole('menuitem', { name: /^Einzelne Tätigkeiten/ }));
    expect(screen.getByRole('heading', { name: `${de.members.areaName.verkauf}, Verkauf` })).toHaveFocus();
    const box = screen.getAllByRole('checkbox', { checked: true })[0] as HTMLElement;
    await userEvent.click(box);
    await waitFor(() => expect((sent('set_role_area')[0] as { rights: { take: string[] } }).rights.take).toHaveLength(1));
    expect(sent('set_role_area')[0]).toMatchObject({ roleId: 'role_v', rights: { give: [] } });
  });
});

describe('a pair that must not meet', () => {
  const withPair = [OWNER, SALES, STORE, { ...BUY, conflicts: [PAIR] }];
  it('stands in its cells, and the menu leads with the ways out', async () => {
    const { sent } = await open({ roles: withPair });
    expect(heads()).toEqual(['Einkauf', 'Verkauf', 'Lager']);
    const marked = within(grid()).getAllByRole('button', { name: new RegExp(`, ${de.members.roles.conflict}$`) });
    expect(marked).toHaveLength(2);
    await userEvent.click(marked[1] as HTMLElement);
    const ways = screen.getAllByRole('menuitem').filter((i) => i.textContent?.includes('entziehen'));
    expect(ways).toHaveLength(2);
    await userEvent.click(ways[1] as HTMLElement);
    await waitFor(() => expect(sent('set_role_area')).toEqual([expect.objectContaining({ roleId: 'role_e', rights: { give: [], take: ['pay'] } })]));
  });
  it('the chip puts the roles with a conflict beside the chosen ones', async () => {
    await open({ roles: withPair, prefs: { 'admin.compare_roles': ['role_v', 'role_l'] } });
    expect(heads()).toEqual(['Verkauf', 'Lager']);
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.conflictChipOne }));
    expect(heads()).toEqual(['Einkauf', 'Verkauf', 'Lager']);
  });
});

describe('with «Speichern» (admin.role_save = button)', () => {
  it('collects per role and stores each on its own', async () => {
    const { sent } = await open({ prefs: { 'admin.role_save': 'button' } });
    for (const name of ['Verkauf', 'Lager']) {
      await userEvent.click(cell(de.members.areaName.verkauf, name));
      await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.kein }));
    }
    expect(sent('set_role_area')).toHaveLength(0);
    const bars = screen.getAllByRole('group', { name: new RegExp(de.members.roles.pendingAria) });
    expect(bars).toHaveLength(2);
    await userEvent.click(within(bars[1] as HTMLElement).getByRole('button', { name: de.members.roles.save }));
    await waitFor(() => expect(sent('set_role_area')).toEqual([expect.objectContaining({ roleId: 'role_l', rights: { give: [], take: ['read_sales'], block: [], unblock: [] } })]));
    await waitFor(() => expect(screen.getAllByRole('group', { name: new RegExp(de.members.roles.pendingAria) })).toHaveLength(1));
  });
});
