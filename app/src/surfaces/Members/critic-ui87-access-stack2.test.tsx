/**
 * Non-author probes, second reading (US-A24.90): a collected change of a role that leaves the comparison before «Speichern».
 * Invented data. DEFECT asserts what should be (`it.fails` while red).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
  role('role_l', 'Lager', ['read_master_data']),
  role('role_k', 'Kasse', ['cash.read']),
];
const ACTIONS = [{ id: 'send_invoice', capabilities: ['read_sales', 'send'], area: 'verkauf' }];
const bar = (name: string) => screen.queryByRole('group', { name: `${name}: ${de.members.roles.pendingAria}` });
const cell = (area: string, name: string) => within(screen.getByRole('table', { name: c.aria })).getByRole('button', { name: new RegExp(`^${area}, ${name}:`) });

/** Anna gives Verkauf the ticks «verwalten» and, in the same draft, blocks sending an invoice. Nothing is stored yet. */
async function draft() {
  const sent: Record<string, unknown>[] = [];
  const client = new TillClient(async (action, input) => {
    if (action === 'whoami') return ok({ actor: 'member:u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: CAPABILITY_IDS });
    if (action === 'list_members') return ok({ members: [] });
    if (action === 'list_roles') return ok({ roles: ROLES, areas: AREA_TABLE, templates: [] });
    if (action === 'list_actions') return ok({ enabled: true, blocked: [], actions: ACTIONS });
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
  await userEvent.click(cell(de.members.areaName.verkauf, 'Verkauf'));
  await userEvent.click(screen.getByRole('menuitem', { name: /^Einzelne Tätigkeiten/ }));
  const single = await screen.findByRole('region', { name: /^Einzelne Tätigkeiten/ });
  await userEvent.click(await waitFor(() => within(single).getByTitle('send_invoice').querySelector('input') as HTMLInputElement));
  await userEvent.click(within(single).getByTitle('manage_dispatch_texts').querySelector('input') as HTMLInputElement);
  expect(bar('Verkauf')?.textContent).toContain('2');
  return sent;
}
/** Verkauf leaves the comparison: its ticks go, its unsaved changes stay in their bar. */
async function untick(name: string) {
  await userEvent.click(screen.getByRole('button', { name: new RegExp(`^(${c.choose}|\\d von \\d)`) }));
  await userEvent.click(await screen.findByRole('menuitemcheckbox', { name }));
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(within(screen.getByRole('table', { name: c.aria })).queryByRole('button', { name: new RegExp(`, ${name}:`) })).toBeNull());
  await new Promise((r) => setTimeout(r, 50));
}
const save = async (name: string) => userEvent.click(within(bar(name) as HTMLElement).getByRole('button', { name: de.members.roles.save }));

afterEach(cleanup);

describe('a collected change of a role that is no longer shown', () => {
  it('HELD: while it is shown, one act stores the right and the blocked activity', async () => {
    const sent = await draft();
    await save('Verkauf');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.['rights']).toEqual({ give: ['manage_dispatch_texts'], take: [], block: ['send_invoice'], unblock: [] });
  });
  it('REPAIRED S-3: not shown any more, «Speichern» stores the right and drops the blocked activity without a word', async () => {
    const sent = await draft();
    await untick('Verkauf');
    expect(bar('Verkauf')).not.toBeNull();
    await save('Verkauf');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0]?.['rights'] as { block: string[] }).block).toEqual(['send_invoice']);
  });
});
