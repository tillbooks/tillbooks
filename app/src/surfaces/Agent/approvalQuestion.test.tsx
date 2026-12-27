/**
 * G04 §0d: every place a Vorschlag is approved from asks before the last backup goes. The same story in Pendenzen, on the
 * Agent page and on the Übersicht.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext } from '../../lib/capabilities';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { Attention } from '../Attention/index';
import { groupedOf } from '../Attention/testing';
import { Agent } from './index';
import { Uebersicht } from '../Uebersicht/index';
import { proposedDeleteTexts } from '../Backups/model';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const actionId = 'act_1';
const facts = { kind: 'backup', createdAt: '2026-12-02T16:40:00.000Z', status: 'complete', restorable: true, lastWayBack: true };
const proposal = {
  actionId, actor: 'agent', dialCapability: 'erase', actionTool: 'delete_backup', agentReason: null, status: 'pending', createdAt: '2026-12-23T08:00:00.000Z', batchable: false,
  payload: { workspaceId: 'ws_test', backupId: 'backup_9', idempotencyKey: 'k1', lastWayBackSeen: true }, backup: { ...facts, lastWayBack: false },
};
const row = {
  queueId: 'agent_action', entityKind: 'agent_action', entityId: actionId, titleKey: 'attention.item.agentAction.title', titleParams: {},
  subtitleKey: 'attention.item.agentAction.subtitle', subtitleParams: { tool: 'delete_backup' }, since: '2026-12-23T07:00:00.000Z', urgency: 'open',
  deepLink: { route: '/agent', params: { actionId } }, proposedBy: 'agent', consequenceKey: 'agent.consequence.erase', figures: null, changedSinceProposal: false,
  decisionOptions: [{ id: 'approve', verb: 'approve_drafted_action', labelKey: 'agent.card.approve', role: 'primary', input: { actionId }, capability: 'manage_agent_dial' }],
};

const tile = {
  tile: 'revenue', ok: true, valueRappen: 3_000_000, currency: 'CHF', range: { from: '2026-12-01', to: '2026-12-31' }, glyph: '◆', detail: {},
  drill: { studioRoute: '/reports', mcpTool: 'aging_report', params: { workspaceId: 'ws_test', bucket: 'overdue' } },
};

const NAME = /Sicherung 02.12.2026, 17:40/;

function show(surface: ReactNode, path: string, over: Record<string, unknown> | null) {
  const approved: Record<string, unknown>[] = [];
  const client = new TillClient(async (action, input) => {
    if (action === 'attention_list') return ok(groupedOf([row], { computedAt: '2026-12-23T08:00:00.000Z', visibleQueues: 1 }));
    if (action === 'list_drafted_actions') return ok({ actions: [proposal], approvalBatchMode: 'tick' });
    if (action === 'approve_drafted_action') {
      const call = input as Record<string, unknown>;
      approved.push(call);
      if (over === null || (over.error === 'last_way_back' && call.lastWayBackSeen === true)) return ok({ status: 'executed' });
      return { status: 409, body: { ok: false, ...over } as never };
    }
    if (action === 'dashboard_overview') return ok({ workspaceId: 'ws_test', tiles: [tile], omitted: [] });
    if (action === 'list_accounts') return ok(listAccountsFixture);
    if (path === '/overview') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return ok();
  });
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('overview.suggestions_layout', 'flat');
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefs}>
            <CapabilitiesContext.Provider value={{ whoami: null, can: () => true, refresh: () => undefined }}>
              <MemoryRouter initialEntries={[path]}>{surface}</MemoryRouter>
            </CapabilitiesContext.Provider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return approved;
}

const approve = async () => userEvent.click((await screen.findAllByRole('button', { name: 'Freigeben' }))[0] as HTMLElement);

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.setAttribute('data-motion', 'calm');
});

describe.each([
  ['Pendenzen', <Attention key="a" />, '/attention'],
  ['Agent', <Agent key="b" />, `/agent?tab=vorschlaege&actionId=${actionId}`],
  ['Übersicht', <Uebersicht key="c" />, '/overview'],
] as const)('approving the deletion of a backup from %s (G04 §0d)', (name, surface, path) => {
  const open = async () => {
    if (name === 'Agent' && screen.queryByRole('button', { name: 'Freigeben' }) === null) await userEvent.click((await screen.findAllByRole('button', { name: NAME }))[0] as HTMLElement);
  };

  it('the last one is asked about in the words of the page Sicherungen; Abbrechen keeps it, the yes says that it was seen', async () => {
    const approved = show(surface, path, { error: 'last_way_back', backup: facts });
    await screen.findAllByText(NAME);
    await open();
    await approve();
    const dialog = await screen.findByRole('alertdialog', { name: 'Sicherung löschen?' });
    expect(within(dialog).getByText('Es ist die letzte Sicherung, die sich hier noch zurückspielen lässt.')).toBeInTheDocument();
    expect(within(dialog).getByText(/vom 02.12.2026, 17:40/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(approved).toEqual([expect.not.objectContaining({ lastWayBackSeen: expect.anything() })]);
    await approve();
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Löschen' }));
    await waitFor(() => expect(approved).toHaveLength(3));
    expect(approved[2]).toMatchObject({ actionId, lastWayBackSeen: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('any other goes with one press, and its id is nowhere on the page', async () => {
    const approved = show(surface, path, null);
    await screen.findAllByText(NAME);
    await open();
    expect(document.body.textContent).not.toMatch(/backup_9|delete.backup/i);
    await approve();
    await waitFor(() => expect(approved).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a file that is not found says why nothing was deleted', async () => {
    show(surface, path, { error: 'backup_file_not_removed', reason: 'not_found' });
    await screen.findAllByText(NAME);
    await open();
    await approve();
    expect((await screen.findAllByText(/TILL findet die Datei dieser Sicherung nicht/)).length).toBeGreaterThan(0);
  });
});

describe('what a Vorschlag to delete a backup says while its file is not found (G04 §0d)', () => {
  const lost = { kind: 'backup', status: 'missing', restorable: false, lastWayBack: false };
  const t = (key: string) => key;
  it('nothing is deleted, unless the proposal is only about the entry', () => {
    expect(proposedDeleteTexts(t, lost, { backupId: 'b' })).toEqual(['backups.delete.notFoundWaits']);
    expect(proposedDeleteTexts(t, lost, { backupId: 'b', fileStays: true })).toEqual(['backups.delete.notFound']);
    expect(proposedDeleteTexts(t, { ...lost, status: 'complete' }, {})).toEqual(['backups.delete.file']);
  });
});
