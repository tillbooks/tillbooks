/**
 * D235 W3 (C01 US-C01.8 to .17): the Pipeline's edit, unpin, archive and copy controls, the close day, the next
 * activity on the card, the drag onto a column, the field history, and the lost reason list. Copy is asserted
 * through the catalogue. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Deals from './index';
import { PrefsProvider } from '../../lib/prefs';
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
            {'prefs_list' in canned ? (
              <PrefsProvider>
                <Deals />
              </PrefsProvider>
            ) : (
              <Deals />
            )}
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

describe('Deals W3', () => {
  it('US-C01.8 edits only what changed through deals_update', async () => {
    const asked = mount([DEAL()], { deals_update: ok({ dealId: 'deal_1' }) });
    await openDeal();
    await userEvent.click(screen.getByRole('button', { name: de.deals.w3.edit }));
    const title = screen.getByRole('textbox', { name: de.deals.field.title });
    await userEvent.clear(title);
    await userEvent.type(title, 'Ladenbau Spiez');
    await userEvent.click(screen.getByRole('button', { name: de.deals.editor.save }));
    await waitFor(() => {
      const u = asked.find((a) => a.action === 'deals_update');
      expect(u?.input.patch).toEqual({ title: 'Ladenbau Spiez' });
    });
  });

  it('US-C01.8 a pinned probability says so and unpins with probability null', async () => {
    const asked = mount([DEAL({ probability: 70, probabilityOverridden: true })], { deals_update: ok({ dealId: 'deal_1' }) });
    await openDeal();
    expect(screen.getByText(new RegExp(de.deals.w3.pinned))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.deals.w3.unpin }));
    await waitFor(() => {
      expect(asked.find((a) => a.action === 'deals_update')?.input.patch).toEqual({ probability: null });
    });
  });

  it('US-C01.11 archives and copies from the detail', async () => {
    const asked = mount([DEAL()], { deals_archive: ok({ dealId: 'deal_1' }), deals_duplicate: ok({ dealId: 'deal_2' }) });
    await openDeal();
    await userEvent.click(screen.getByRole('button', { name: de.deals.w3.duplicate }));
    await waitFor(() => expect(asked.some((a) => a.action === 'deals_duplicate' && a.input.dealId === 'deal_1')).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: de.deals.w3.archive }));
    await waitFor(() => expect(asked.some((a) => a.action === 'deals_archive' && a.input.dealId === 'deal_1')).toBe(true));
  });

  it('US-C01.9 a won deal shows its close day', async () => {
    mount([DEAL({ status: 'won', stageId: 'st_won', probability: 100, closedAt: '2026-07-14T09:00:00.000Z' })]);
    await openDeal();
    expect(screen.getByText(de.deals.w3.closedWon)).toBeInTheDocument();
  });

  it('US-C01.12 the card shows the next task, or that nothing is planned; the detail lists the timeline and history', async () => {
    mount(
      [DEAL(), DEAL({ id: 'deal_2', title: 'Messestand', nextTask: { id: 't1', title: 'Offerte nachfassen', dueAt: '2026-07-20', reminderAt: null } })],
      {
        deals_history: ok({
          dealId: 'deal_1',
          history: [{ verb: 'deals_move', field: 'stageId', from: 'st_lead', to: 'st_qual', actor: 'studio', at: '2026-07-02T00:00:00.000Z' }],
        }),
      },
    );
    expect(await screen.findByText(/Offerte nachfassen/)).toBeInTheDocument();
    expect(screen.getAllByText(de.deals.w3.nothingPlanned).length).toBeGreaterThan(0);
    await openDeal();
    expect(screen.getByText(/Deal angelegt: Ladenbau Thun/)).toBeInTheDocument();
    expect(await screen.findByText(/Lead → Qualifiziert/)).toBeInTheDocument();
  });

  it('US-C01.13 a card dropped on another open stage calls deals_move', async () => {
    const asked = mount([DEAL()], { deals_move: ok({ dealId: 'deal_1' }) });
    await screen.findByText('Ladenbau Thun');
    const card = screen.getByRole('button', { name: /Ladenbau Thun/ }).closest('li') as HTMLElement;
    const column = screen.getByRole('heading', { name: /Qualifiziert/ }).closest('section') as HTMLElement;
    const data = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? '' };
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(column, { dataTransfer });
    fireEvent.drop(column, { dataTransfer });
    await waitFor(() => {
      const move = asked.find((a) => a.action === 'deals_move');
      expect(move?.input).toMatchObject({ dealId: 'deal_1', stageId: 'st_qual' });
    });
  });
});

describe('Deals W3, the pipeline settings', () => {
  it('US-C01.15 archives an open stage and names the refusal when it still holds deals', async () => {
    const asked = mount([DEAL()], { pipeline_stages_upsert: { status: 422, body: { ok: false, error: 'stage_has_deals', stageId: 'st_qual', openDeals: 1 } } });
    await screen.findByText('Ladenbau Thun');
    await userEvent.click(screen.getByRole('button', { name: 'Pipeline bearbeiten' }));
    await userEvent.click(screen.getAllByRole('button', { name: de.deals.w3.archiveStage })[1] as HTMLElement);
    await waitFor(() => {
      expect(asked.find((a) => a.action === 'pipeline_stages_upsert')?.input).toMatchObject({ stageId: 'st_qual', archived: true });
    });
    expect((await screen.findAllByText(de.deals.error.stage_has_deals)).length).toBeGreaterThan(0);
  });
});

describe('Deals W3, labels', () => {
  it('US-C01.10 shows the labels on the card and sends edited labels as a list', async () => {
    const asked = mount([DEAL({ labels: ['Messe'] })], { deals_update: ok({ dealId: 'deal_1' }) });
    expect(await screen.findByText('Messe')).toBeInTheDocument();
    await openDeal();
    await userEvent.click(screen.getByRole('button', { name: de.deals.w3.edit }));
    const field = screen.getByRole('textbox', { name: de.deals.w3.labels });
    await userEvent.clear(field);
    await userEvent.type(field, 'Messe, Bern');
    await userEvent.click(screen.getByRole('button', { name: de.deals.editor.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'deals_update')?.input.patch).toEqual({ labels: ['Messe', 'Bern'] }));
  });
});

describe('Deals as a table', () => {
  it('sorts by value and hides the columns deals.columns does not name', async () => {
    mount([DEAL(), DEAL({ id: 'deal_2', title: 'Küche Bern', valueMinor: 90000 })], {
      prefs_list: ok({ prefs: [{ key: 'deals.view', value: 'list', source: 'user' }, { key: 'deals.columns', value: ['contact', 'value'], source: 'user' }] }),
    });
    await screen.findByRole('table');
    const titles = () => screen.getAllByRole('row').slice(1).map((row) => row.firstElementChild?.textContent);
    expect(titles()).toEqual(['Ladenbau Thun', 'Küche Bern']);
    await waitFor(() => expect(screen.queryByRole('columnheader', { name: new RegExp(de.deals.w3.col.stage) })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${de.deals.w3.col.value}`) }));
    expect(titles()).toEqual(['Küche Bern', 'Ladenbau Thun']);
  });
});
