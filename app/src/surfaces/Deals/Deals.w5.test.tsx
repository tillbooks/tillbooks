/**
 * D235 W5 (C01 US-C01.10, .11, .15, .16, .19, .20): the Add now off controls of the Pipeline. Each shows only when its
 * setting is on (D172): delete, merge, the source, the idle mark, own activity types, the lead move. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Deals from './index';
import de from './messages.de-CH.json';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
}

const STAGES = [
  { id: 'st_lead', name: 'Lead', sort: 0, probability: 10, outcome: null },
  { id: 'st_qual', name: 'Qualifiziert', sort: 1, probability: 35, outcome: null },
  { id: 'st_won', name: 'Gewonnen', sort: 3, probability: 100, outcome: 'won' },
  { id: 'st_lost', name: 'Verloren', sort: 4, probability: 0, outcome: 'lost' },
];

const DEAL = (over: Record<string, unknown> = {}) => ({
  id: 'deal_1',
  contactId: 'contact_1',
  stageId: 'st_lead',
  title: 'Ladenbau Thun',
  status: 'open',
  probability: 10,
  probabilityOverridden: false,
  valueMinor: 250000,
  currency: 'CHF',
  valueBaseMinor: 250000,
  weightedMinor: 25000,
  expectedCloseOn: null,
  lostReason: null,
  quoteId: null,
  closedAt: null,
  archivedAt: null,
  nextTask: null,
  chain: { quote: null, orders: [], invoices: [] },
  timeline: [{ id: 'a1', kind: 'note', body: 'Deal angelegt: Ladenbau Thun', occurredAt: '2026-07-01T00:00:00.000Z' }],
  ...over,
});

const BOARD = (deals: Record<string, unknown>[], over: Record<string, unknown> = {}) =>
  ok({
    pipelines: [{ id: 'pl_1', name: 'Pipeline' }],
    pipeline: { id: 'pl_1', name: 'Pipeline' },
    stages: STAGES,
    deals,
    weightedTotalMinor: 25000,
    total: deals.length,
    baseCurrency: 'CHF',
    lostReasons: ['Preis', 'Mitbewerber'],
    lostReasonMode: 'list_or_free',
    ...over,
  });

function mount(deals: Record<string, unknown>[], extra: Canned = {}, over: Record<string, unknown> = {}) {
  const asked: Asked = [];
  const canned: Canned = {
    deals_list: BOARD(deals, over),
    list_saved_views: ok({ savedViews: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Atelier Feldmann GmbH' }] }),
    deals_history: ok({ dealId: 'deal_1', history: [] }),
    ...extra,
  };
  render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Deals />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

const openDeal = async () => {
  await screen.findByText('Ladenbau Thun');
  await userEvent.click(screen.getByRole('button', { name: /Ladenbau Thun/ }));
};

describe('Deals W5', () => {
  it('defaults show none of the W5 controls', async () => {
    mount([DEAL()]);
    await openDeal();
    expect(screen.queryByRole('button', { name: de.deals.w5.delete })).toBeNull();
    expect(screen.queryByRole('button', { name: de.deals.w5.merge })).toBeNull();
    expect(screen.queryByRole('form', { name: de.deals.w5.toPipeline })).toBeNull();
  });

  it('US-C01.11 deletes under allow_delete after a confirm', async () => {
    const asked = mount([DEAL()], { deals_delete: ok({ dealId: 'deal_1', deletedDealId: 'deal_1' }) }, { options: { allowDelete: true } });
    await openDeal();
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await userEvent.click(screen.getByRole('button', { name: de.deals.w5.delete }));
      await waitFor(() => expect(asked.some((a) => a.action === 'deals_delete' && a.input.dealId === 'deal_1')).toBe(true));
    } finally {
      window.confirm = confirm;
    }
  });

  it('US-C01.19 merges another open deal of the same contact with a reason', async () => {
    const asked = mount(
      [DEAL(), DEAL({ id: 'deal_2', title: 'Ladenbau Thun (doppelt)' })],
      { deals_merge: ok({ survivorId: 'deal_1', mergedId: 'deal_2' }) },
      { options: { allowMerge: true } },
    );
    await screen.findByText('Ladenbau Thun');
    await userEvent.click(screen.getAllByRole('button', { name: /Ladenbau Thun/ })[0]);
    await userEvent.click(screen.getByRole('button', { name: de.deals.w5.merge }));
    const form = screen.getByRole('form', { name: de.deals.w5.merge });
    const pick = within(form).getByRole('combobox', { name: de.deals.w5.mergeWith });
    await userEvent.click(pick);
    await userEvent.click(await screen.findByRole('option', { name: 'Ladenbau Thun (doppelt)' }));
    await userEvent.type(within(form).getByRole('textbox', { name: de.deals.w5.mergeReason }), 'doppelt erfasst');
    await userEvent.click(within(form).getByRole('button', { name: de.deals.w5.merge }));
    await waitFor(() => {
      const m = asked.find((a) => a.action === 'deals_merge');
      expect(m?.input).toMatchObject({ survivorId: 'deal_1', mergedId: 'deal_2', reason: 'doppelt erfasst' });
    });
  });

  it('US-C01.15 marks a card idle past the stage rotDays', async () => {
    mount([DEAL({ idleDays: 40, rotting: true })]);
    expect(await screen.findByText(de.deals.w5.idle.replace('{days}', '40'))).toBeInTheDocument();
  });

  it('US-C01.20 own activity types send the label as type', async () => {
    const asked = mount(
      [DEAL()],
      { deals_log_activity: ok({ activity: { id: 'a2' }, taskId: null }) },
      { activityTypes: [{ label: 'Besichtigung', kind: 'meeting' }, { label: 'Notiz', kind: 'note' }] },
    );
    await openDeal();
    await userEvent.type(screen.getByRole('textbox', { name: de.deals.activity.body }), 'Laden besichtigt');
    await userEvent.click(screen.getByRole('button', { name: de.deals.activity.log }));
    await waitFor(() => {
      const l = asked.find((a) => a.action === 'deals_log_activity');
      expect(l?.input).toMatchObject({ type: 'Besichtigung', body: 'Laden besichtigt' });
      expect(l?.input.kind).toBeUndefined();
    });
  });

  it('US-C01.16 a lead in the inbox moves into a sales pipeline', async () => {
    const asked = mount([DEAL()], { deals_move: ok({ dealId: 'deal_1' }) }, {
      pipelines: [{ id: 'pl_1', name: 'Leads', isLeadInbox: true }, { id: 'pl_2', name: 'Verkauf' }],
      pipeline: { id: 'pl_1', name: 'Leads', isLeadInbox: true },
      options: { leads: true },
    });
    await openDeal();
    const form = screen.getByRole('form', { name: de.deals.w5.toPipeline });
    await userEvent.click(within(form).getByRole('combobox', { name: de.deals.w5.toPipeline }));
    await userEvent.click(await screen.findByRole('option', { name: 'Verkauf' }));
    await userEvent.click(within(form).getByRole('button', { name: de.deals.w5.convert }));
    await waitFor(() => expect(asked.find((a) => a.action === 'deals_move')?.input).toMatchObject({ dealId: 'deal_1', pipelineId: 'pl_2' }));
  });
});
