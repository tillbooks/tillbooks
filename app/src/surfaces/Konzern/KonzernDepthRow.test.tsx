/**
 * A46 K2 (US-A46.1): the Konzern row on Einstellungen › Bereiche. Nothing in a book outside a group or for a reader
 * the group does not name; the depth with its four values for a reader with group.view, set by group_setting_set.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { KonzernDepthRow } from './KonzernDepthRow';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function renderRow(routes: Record<string, RestResponse>) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    return routes[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const view = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_holding">
          <KonzernDepthRow />
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...view, calls };
}

describe('the Konzern row on Bereiche (US-A46.1)', () => {
  it('renders nothing in a book outside a group', async () => {
    const { container, calls } = renderRow({ ic_vat_map_list: ok({ rows: [] }) });
    await waitFor(() => expect(calls.some((c) => c.action === 'ic_vat_map_list')).toBe(true));
    expect(container.textContent).toBe('');
    expect(calls.some((c) => c.action === 'group_get')).toBe(false);
  });

  it('renders nothing for a reader the group does not name (no group id in the seat)', async () => {
    const { container, calls } = renderRow({ ic_vat_map_list: ok({ rows: [], seat: { members: [], partners: [] } }) });
    await waitFor(() => expect(calls.some((c) => c.action === 'ic_vat_map_list')).toBe(true));
    expect(container.textContent).toBe('');
  });

  it('is there while the group is off, for the person who may switch it on, and for nobody else', async () => {
    const off = (canSwitchOn: boolean) => ({
      ic_vat_map_list: ok({ rows: [], groupOff: { groupId: 'grp_1', canSwitchOn } }),
      group_get: ok({ settings: { 'group.depth': 'off' } }),
      group_setting_set: ok({ unchanged: false }),
    });
    const reader = renderRow(off(false));
    await waitFor(() => expect(reader.calls.some((c) => c.action === 'ic_vat_map_list')).toBe(true));
    expect(reader.container.textContent).toBe('');
    reader.unmount();
    const { calls } = renderRow(off(true));
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppensicht' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'group_setting_set')).toBe(true));
    expect(calls.find((c) => c.action === 'group_setting_set')?.input).toMatchObject({ groupId: 'grp_1', key: 'group.depth', value: 'view' });
  });

  it('shows the depth to a reader with group.view and sets it with group_setting_set', async () => {
    const { calls } = renderRow({
      ic_vat_map_list: ok({ rows: [], seat: { groupId: 'grp_1', depth: 'view', members: [], partners: [] } }),
      group_get: ok({ settings: { 'group.depth': 'view' } }),
      group_setting_set: ok({ unchanged: false }),
    });
    const intercompany = await screen.findByRole('radio', { name: 'Intercompany' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Gruppensicht' })).toBeChecked());
    await userEvent.click(intercompany);
    await waitFor(() => expect(calls.some((c) => c.action === 'group_setting_set')).toBe(true));
    const set = calls.find((c) => c.action === 'group_setting_set')?.input;
    expect(set).toMatchObject({ groupId: 'grp_1', key: 'group.depth', value: 'intercompany' });
  });
});
