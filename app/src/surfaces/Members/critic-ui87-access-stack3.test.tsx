/**
 * Non-author probes, third reading (US-A24.90, S-3 after its repair): drafts of the comparison whose role is hidden, whose read is
 * repeated, or whose read fails. Invented data. DEFECT asserts what should be (red on 8383b39821).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
const ROLES = [
  role('owner', 'owner', CAPABILITY_IDS, { isBuiltin: true, isFixed: true }),
  role('role_v', 'Verkauf', ['read_sales', 'issue', 'send']),
  role('role_x', 'Paar', ['pay', 'review'], { conflicts: ['pay+review'] }),
  role('role_y', 'Paarung', ['pay', 'review'], { conflicts: ['pay+review'] }),
  role('role_l', 'Lager', ['read_master_data']),
  role('role_k', 'Kasse', ['cash.read']),
];
const ACTIONS = [{ id: 'send_invoice', capabilities: ['read_sales', 'send'], area: 'verkauf' }];
const bar = (name: string) => screen.queryByRole('group', { name: `${name}: ${de.members.roles.pendingAria}` });
const cell = (area: string, name: string) => within(screen.getByRole('table', { name: c.aria })).getByRole('button', { name: new RegExp(`^${area}, ${name}:`) });

/** The comparison, three columns, «Speichern» on. `fails` says whose blocked activities can not be read from now on. */
async function open() {
  const sent: Record<string, unknown>[] = [];
  const fails = new Set<string>();
  const reads: string[] = [];
  const client = new TillClient(async (action, input) => {
    if (action === 'whoami') return ok({ actor: 'member:u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: CAPABILITY_IDS });
    if (action === 'list_members') return ok({ members: [] });
    if (action === 'list_roles') return ok({ roles: ROLES.map((r) => ({ ...r })), areas: AREA_TABLE, templates: [] });
    if (action === 'list_actions') {
      reads.push(String(input['roleId']));
      if (fails.has(String(input['roleId']))) return { status: 503, body: { ok: false, error: 'unavailable' } };
      return ok({ enabled: true, blocked: [], actions: ACTIONS });
    }
    if (action === 'set_role_area') {
      sent.push(input);
      return ok({ given: [], taken: [], blocked: [], unblocked: [] });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries({ 'admin.roles_view': 'compare', 'admin.role_save': 'button', 'admin.compare_roles': ['role_v', 'role_l', 'role_k'] })) await store.set(k, v as never);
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
  await waitFor(() => expect(reads.filter((id) => id === 'role_v').length).toBeGreaterThan(0));
  await settle();
  return { sent, fails, reads };
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
async function single(name: string) {
  await userEvent.click(cell(de.members.areaName.verkauf, name));
  await userEvent.click(screen.getByRole('menuitem', { name: /^Einzelne Tätigkeiten/ }));
  return screen.findByRole('region', { name: /^Einzelne Tätigkeiten/ });
}
const tick = async (region: HTMLElement, id: string) => {
  await userEvent.click(within(region).getByTitle(id).querySelector('input') as HTMLInputElement);
};
const saveButton = (name: string) => within(bar(name) as HTMLElement).getByRole('button', { name: de.members.roles.save }) as HTMLButtonElement;
const rightsOf = (input: Record<string, unknown> | undefined) => input?.['rights'];
/** The chooser: one role in or out of the comparison. */
async function choose(name: string) {
  await userEvent.click(screen.getByRole('button', { name: new RegExp(`^(${c.choose}|\\d von \\d)`) }));
  await userEvent.click(await screen.findByRole('menuitemcheckbox', { name }));
  await userEvent.keyboard('{Escape}');
  await settle();
}

afterEach(cleanup);

describe('S-3 after its repair', () => {
  it('HELD: a draft of a blocked activity alone keeps its bar when the role leaves the comparison, and is stored', async () => {
    const { sent } = await open();
    await tick(await single('Verkauf'), 'send_invoice');
    await choose('Verkauf');
    expect(bar('Verkauf')?.textContent).toContain('1');
    await userEvent.click(saveButton('Verkauf'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(rightsOf(sent[0])).toEqual({ give: [], take: [], block: ['send_invoice'], unblock: [] });
  });

  it('HELD: the conflict chip fills the columns with other roles, and the hidden draft is stored whole', async () => {
    const { sent } = await open();
    const region = await single('Verkauf');
    await tick(region, 'send_invoice');
    await tick(region, 'manage_dispatch_texts');
    await userEvent.click(screen.getByRole('button', { name: /Konflikt/ }));
    await settle();
    await userEvent.click(saveButton('Verkauf'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(rightsOf(sent[0])).toEqual({ give: ['manage_dispatch_texts'], take: [], block: ['send_invoice'], unblock: [] });
  });

  it('HELD: two drafts, the first one stored: the roles are read again and the second one is stored whole', async () => {
    const { sent } = await open();
    const v = await single('Verkauf');
    await tick(v, 'send_invoice');
    await tick(v, 'manage_dispatch_texts');
    await tick(await single('Kasse'), 'manage_dispatch_texts');
    await choose('Verkauf');
    await userEvent.click(saveButton('Kasse'));
    await settle();
    expect(bar('Kasse')).toBeNull();
    await userEvent.click(saveButton('Verkauf'));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(rightsOf(sent[1])).toEqual({ give: ['manage_dispatch_texts'], take: [], block: ['send_invoice'], unblock: [] });
  });

  it('HELD: while the read of the blocked activities fails, «Speichern» rests and stores nothing', async () => {
    const { sent, fails } = await open();
    const v = await single('Verkauf');
    await tick(v, 'send_invoice');
    await tick(v, 'manage_dispatch_texts');
    fails.add('role_v');
    await choose('Paar');
    expect(saveButton('Verkauf').disabled).toBe(true);
    // Both still wait and both are counted, though what the role blocks today is unknown.
    expect(bar('Verkauf')?.textContent).toContain('2');
    await userEvent.click(saveButton('Verkauf'));
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('REPAIRED V-2: the read fails, one more right is ticked: «Speichern» does not store the rights without the blocked activity', async () => {
    const { sent, fails } = await open();
    const v = await single('Verkauf');
    await tick(v, 'send_invoice');
    await tick(v, 'manage_dispatch_texts');
    fails.add('role_v');
    await choose('Paar');
    expect(saveButton('Verkauf').disabled).toBe(true);
    await tick(screen.getByRole('region', { name: /^Einzelne Tätigkeiten/ }), 'dun');
    const save = saveButton('Verkauf');
    if (!save.disabled) await userEvent.click(save);
    await settle();
    // Nothing stored, or everything that was chosen: never the rights alone.
    for (const input of sent) expect((rightsOf(input) as { block: string[] }).block).toEqual(['send_invoice']);
  });
});
