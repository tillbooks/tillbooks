/**
 * US-A14.25: every place an agent's refund is approved from shows the engine's question when it is more than the customer
 * has with you, and the yes carries the figures shown. The same story in Pendenzen, on the Agent page and on the Übersicht.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse } from '../lib/client';
import { I18nProvider } from '../i18n';
import { WorkspaceProvider } from '../app/workspace';
import { CapabilitiesContext } from '../lib/capabilities';
import { PrefsProvider, PrefsStore } from '../lib/prefs';
import { Attention } from '../surfaces/Attention/index';
import { groupedOf } from '../surfaces/Attention/testing';
import { Agent } from '../surfaces/Agent/index';
import { Uebersicht } from '../surfaces/Uebersicht/index';
import listAccountsFixture from '../surfaces/Accounts/list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const over = {
  code: 'refund_over_credit', customerId: 'c1', currency: 'CHF', refundMinor: 108_100, creditMinor: 60_000, overMinor: 48_100, heldMinor: 60_000, missingMinor: 48_100,
  figures: { billedMinor: 108_100, creditedMinor: 108_100, receivedMinor: 60_000, deductedMinor: 0, refundedMinor: 0, stillOpenMinor: 0 },
  dueInvoices: [], laterInvoices: [], likely: [],
};
const actionId = 'act_1';
const proposal = {
  actionId, actor: 'agent', dialCapability: 'pay', actionTool: 'record_payment', agentReason: null, status: 'pending', createdAt: '2026-12-23T08:00:00.000Z', batchable: false,
  payload: { workspaceId: 'ws_test', direction: 'outgoing', date: '2026-12-23', amountMinor: 108_100, idempotencyKey: 'k1' },
};
const row = {
  queueId: 'agent_action', entityKind: 'agent_action', entityId: actionId, titleKey: 'attention.item.agentAction.title', titleParams: {},
  subtitleKey: 'attention.item.agentAction.subtitle', subtitleParams: { tool: 'record_payment' }, since: '2026-12-23T07:00:00.000Z', urgency: 'open',
  deepLink: { route: '/agent', params: { actionId } }, proposedBy: 'agent', consequenceKey: 'agent.consequence.pay', figures: null, changedSinceProposal: false,
  decisionOptions: [{ id: 'approve', verb: 'approve_drafted_action', labelKey: 'agent.card.approve', role: 'primary', input: { actionId }, capability: 'manage_agent_dial' }],
};

const tile = {
  tile: 'revenue', ok: true, valueRappen: 3_000_000, currency: 'CHF', range: { from: '2026-12-01', to: '2026-12-31' }, glyph: '◆', detail: {},
  drill: { studioRoute: '/reports', mcpTool: 'aging_report', params: { workspaceId: 'ws_test', bucket: 'overdue' } },
};

/** What the engine finds too much at each press: the stand-in compares as `record_payment` does. */
type State = { overMinor: number };

function show(surface: ReactNode, path: string, state: State) {
  const approved: Record<string, unknown>[] = [];
  const client = new TillClient(async (action, input) => {
    if (action === 'attention_list') return ok(groupedOf([row], { computedAt: '2026-12-23T08:00:00.000Z', visibleQueues: 1 }));
    if (action === 'list_drafted_actions') {
      return ok({ actions: [proposal], approvalBatchMode: 'tick' });
    }
    if (action === 'approve_drafted_action') {
      const call = input as { expectedRefundOver?: { overMinor: number }[] };
      approved.push(call);
      if (state.overMinor <= (call.expectedRefundOver?.[0]?.overMinor ?? 0)) return ok({ status: 'executed' });
      return { status: 409, body: { ok: false, error: 'refund_credit_moved', refundOverCredit: [{ ...over, overMinor: state.overMinor }] } };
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
] as const)('approving a refund from %s (US-A14.25)', (name, surface, path) => {
  const open = async () => {
    if (name === 'Agent' && screen.queryByRole('button', { name: 'Freigeben' }) === null) await userEvent.click((await screen.findAllByRole('button', { name: /Zahlung erfassen/ }))[0] as HTMLElement);
  };

  it('asks with the engine\'s figures; Abbrechen sends nothing more, the yes sends what was shown', async () => {
    const approved = show(surface, path, { overMinor: 48_100 });
    await screen.findAllByText(/Zahlung erfassen/);
    await open();
    await approve();
    const dialog = await screen.findByRole('alertdialog', { name: 'Auszahlung freigeben?' });
    expect(within(dialog).getByText('CHF 481.00 zu viel')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(approved).toEqual([expect.not.objectContaining({ expectedRefundOver: expect.anything() })]);
    await approve();
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Trotzdem freigeben' }));
    await waitFor(() => expect(approved).toHaveLength(3));
    expect(approved[2]).toMatchObject({ actionId, expectedRefundOver: [{ currency: 'CHF', overMinor: 48_100 }] });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('more is too much by the time of the yes: the question comes back with the new figure', async () => {
    const state = { overMinor: 48_100 };
    show(surface, path, state);
    await screen.findAllByText(/Zahlung erfassen/);
    await open();
    await approve();
    const dialog = await screen.findByRole('alertdialog');
    state.overMinor = 108_100;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem freigeben' }));
    expect(await screen.findByText("CHF 1'081.00 zu viel")).toBeInTheDocument();
  });

  it('a covered refund is approved with one press and no question', async () => {
    const approved = show(surface, path, { overMinor: 0 });
    await screen.findAllByText(/Zahlung erfassen/);
    await open();
    await approve();
    await waitFor(() => expect(approved).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
