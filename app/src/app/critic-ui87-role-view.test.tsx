/** Non-author probes on the eye on a role (US-A24.32): what a tab sends while it says «Nur Ansicht». Invented data. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TillClient } from '../lib/client';
import { ROLE_VIEW_KEY } from '../lib/role-view';

beforeEach(() => window.sessionStorage.setItem(ROLE_VIEW_KEY, JSON.stringify({ workspaceId: 'ws_1', roleId: 'viewer', from: '/' })));
afterEach(() => window.sessionStorage.clear());

async function sentBy(action: string, input: Record<string, unknown>) {
  const sent: Record<string, unknown>[] = [];
  const client = new TillClient(async (_a, i) => {
    sent.push(i);
    return { status: 200, body: { ok: true } };
  });
  await client.call(action, input);
  return sent[0] as Record<string, unknown>;
}

describe('writes from a tab in a view', () => {
  it('CONTROL: a write that names the company carries the role, so the engine refuses it', async () => {
    expect(await sentBy('settings_set', { workspaceId: 'ws_1', key: 'x' })).toHaveProperty('asRole', 'viewer');
  });
  // The Konzern row in Einstellungen › Bereiche and the Konzern pages send these, the start pages the last two.
  for (const [action, input] of [
    ['group_setting_set', { groupId: 'grp_1', key: 'group.depth', value: 'off' }],
    ['group_chart_set', { groupId: 'grp_1' }],
    ['group_rate_set', { groupId: 'grp_1' }],
    ['create_workspace', { name: 'Muster' }],
    ['restore_backup', { path: 'x' }],
  ] as const)
    it(`REPAIRED E-1: ${action} names no company, goes out without the role and is carried out`, async () => {
      expect(await sentBy(action, input)).toHaveProperty('asRole', 'viewer');
    });
});
