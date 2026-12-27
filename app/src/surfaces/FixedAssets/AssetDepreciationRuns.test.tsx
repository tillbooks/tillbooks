/**
 * H04, the Fixed Assets -> Depreciation Runs surface. Follows the AssetDepreciation discipline: canned
 * transport, copy read from the message fragment. Asserts what this screen exists to prove: past runs
 * list with the text they were booked with, a waiting draft can be posted, a posted run can be Reversed. Calculating and
 * booking a new run is the register's (assets-3): `AssetRun.test.tsx`. The writes gate on `post`.
 */
import { describe, it, expect } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetDepreciationRuns } from './AssetDepreciationRuns';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const POSTED_RUN = {
  id: 'adrun_1',
  period: '2026-02',
  status: 'posted',
  totalAmountRappen: 100_000,
  assetCount: 1,
  postedAt: '2026-02-28T00:00:00.000Z',
  journalEntryId: 'entry_2',
};

const DRAFT_RUN = { id: 'adrun_2', period: '2026-03', status: 'draft', totalAmountRappen: 100_000, assetCount: 1, postedAt: null, journalEntryId: null };
const baseCanned = (over: Partial<Canned> = {}): Canned => ({
  asset_depreciation_run_list: ok({ runs: [POSTED_RUN], total: 1 }),
  asset_depreciation_run_post: ok({ run: { ...DRAFT_RUN, status: 'posted', journalEntryId: 'entry_9' }, journalEntryId: 'entry_9', lines: [] }),
  asset_depreciation_run_reverse: ok({ run: { ...POSTED_RUN, status: 'reversed' }, reversingJournalEntryId: 'entry_10' }),
  asset_depreciation_run_get: ok({ run: POSTED_RUN, lines: [] }),
  ...over,
});

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, at = '/depreciation-runs') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[at]}>
            <AssetDepreciationRuns />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('AssetDepreciationRuns', () => {
  it('lists past runs on load', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByText('Februar 2026')).toBeInTheDocument();
    // Every run is booked with the usual text: no column repeats it.
    expect(screen.queryByText(de.assets.depreciationRun.status.posted)).toBeNull();
    expect(screen.queryByRole('columnheader', { name: new RegExp(de.assets.depreciationRun.col.status) })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: new RegExp(de.assets.run.text) })).toBeNull();
  });

  it('a state or a text that differs brings its column, filled only where it differs', async () => {
    renderSurface(
      baseCanned({
        asset_depreciation_run_list: ok({ runs: [{ ...DRAFT_RUN, description: null }, { ...POSTED_RUN, description: 'Nachgeholt' }], total: 2 }),
      }),
    );
    expect(await screen.findByText('Nachgeholt')).toBeInTheDocument();
    expect(screen.getByText(de.assets.depreciationRun.status.draft)).toBeInTheDocument();
    expect(screen.queryByText(de.assets.depreciationRun.status.posted)).toBeNull();
  });

  it('without the right the page is the padlock, not a red error', async () => {
    const denied: RestResponse = { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_books' } };
    renderSurface(baseCanned({ asset_depreciation_run_list: denied }));
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Bücher und Auswertungen lesen».');
    // The page keeps its head: Register stays one press away.
    expect(screen.getByRole('heading', { name: de.assets.page.title })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Register' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(de.assets.run.open)).toBeNull();
  });

  it('posts a waiting draft from its row, behind the confirm', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(
      baseCanned({
        asset_depreciation_run_list: ok({ runs: [DRAFT_RUN, POSTED_RUN], total: 2 }),
        asset_depreciation_run_get: ok({ run: DRAFT_RUN, lines: [], stale: false, staleReason: null, staleAssetIds: [] }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await screen.findByText('März 2026');
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf März 2026' }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.depreciationRun.post }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: de.assets.depreciationRun.postConfirm }));
    await waitFor(() =>
      expect(asked.some((a) => a.action === 'asset_depreciation_run_post' && a.input.runId === 'adrun_2' && typeof a.input.idempotencyKey === 'string')).toBe(true),
    );
  });

  it('shows the text a run was booked with', async () => {
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: [{ ...POSTED_RUN, description: 'AfA Februar' }], total: 1 }) }));
    expect(await screen.findByText('AfA Februar')).toBeInTheDocument();
  });

  it('a draft the list calls stale carries the mark, and its menu offers no posting', async () => {
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: [{ ...DRAFT_RUN, stale: true }], total: 1 }) }));
    const user = userEvent.setup();
    expect(await screen.findByText(de.assets.depreciationRun.stale.mark)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf März 2026' }));
    expect(screen.getByRole('menuitem', { name: de.assets.depreciationRun.post })).toHaveAttribute('aria-disabled', 'true');
  });

  it('reverses a posted run through the Reverse action, carrying the stated reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    await screen.findByText('Februar 2026');
    const user = userEvent.setup();
    // Reverse asks WHY first: a money-path correction is never one unexplained click.
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf Februar 2026' })); // K-21
    await user.click(screen.getByRole('menuitem', { name: de.assets.depreciationRun.reverse }));
    const field = await screen.findByLabelText(de.assets.depreciationRun.reverseReason);
    await user.type(field, 'Nutzungsdauer falsch erfasst');
    await user.click(screen.getByText(de.assets.depreciationRun.reverseConfirm));
    await waitFor(() =>
      expect(
        asked.some(
          (a) =>
            a.action === 'asset_depreciation_run_reverse' &&
            a.input.runId === 'adrun_1' &&
            a.input.reason === 'Nutzungsdauer falsch erfasst' &&
            typeof a.input.idempotencyKey === 'string',
        ),
      ).toBe(true),
    );
  });

  it('cancelling the reverse prompt calls nothing', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    await screen.findByText('Februar 2026');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf Februar 2026' })); // K-21
    await user.click(screen.getByRole('menuitem', { name: de.assets.depreciationRun.reverse }));
    await screen.findByLabelText(de.assets.depreciationRun.reverseReason);
    await user.click(screen.getByText(de.assets.depreciationRun.reverseCancel));
    expect(asked.some((a) => a.action === 'asset_depreciation_run_reverse')).toBe(false);
  });

  it('opens the run named in the address and names its asset by number, never the internal id', async () => {
    renderSurface(
      baseCanned({
        asset_depreciation_run_get: ok({
          run: POSTED_RUN,
          lines: [{ id: 'adline_1', assetId: 'as_1', assetNumber: 'FA-0001', amountRappen: 100_000, accumulatedBeforeRappen: 0, accumulatedAfterRappen: 100_000, nbvAfterRappen: 1_100_000, isFinal: false }],
        }),
      }),
      undefined,
      '/depreciation-runs?run=adrun_1',
    );
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
    expect(screen.queryByText('as_1')).not.toBeInTheDocument();
  });

  it('a draft shows every line it will book, whatever filter is kept from a booked run', async () => {
    const line = (n: number) => ({ id: `adline_${n}`, assetId: `as_${n}`, assetNumber: `FA-000${n}`, amountRappen: 50_000, accumulatedBeforeRappen: 0, accumulatedAfterRappen: 50_000, nbvAfterRappen: 1, isFinal: false });
    window.localStorage.setItem('till.head.asset-run-lines', JSON.stringify({ filters: { asset: 'FA-0001' }, sort: null }));
    try {
      renderSurface(baseCanned({ asset_depreciation_run_get: ok({ run: POSTED_RUN, lines: [line(1), line(2)] }) }), undefined, '/depreciation-runs?run=adrun_1');
      expect((await screen.findAllByText('FA-0001')).length).toBeGreaterThan(0);
      expect(screen.queryByText('FA-0002')).toBeNull();
      cleanup();
      renderSurface(
        baseCanned({
          asset_depreciation_run_list: ok({ runs: [DRAFT_RUN], total: 1 }),
          asset_depreciation_run_get: ok({ run: DRAFT_RUN, lines: [line(1), line(2)], stale: false, staleReason: null, staleAssetIds: [] }),
        }),
        undefined,
        '/depreciation-runs?run=adrun_2',
      );
      expect(await screen.findByText('FA-0002')).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem('till.head.asset-run-lines');
    }
  });

  it('sorts months, quarters and years by when they end', async () => {
    const run = (period: string) => ({ ...POSTED_RUN, id: `adrun_${period}`, period });
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: ['2026', '2025-11', '2026-Q1', '2026-04', '2026-02'].map(run), total: 5 }) }));
    await screen.findByText('Februar 2026');
    await userEvent.setup().click(screen.getByRole('button', { name: de.assets.depreciationRun.col.period }));
    expect(screen.getAllByRole('rowheader').map((h) => h.textContent)).toEqual(['November 2025', 'Februar 2026', 'Q1 2026', 'April 2026', '2026']);
  });

  it('shows the empty state when there are no runs', async () => {
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: [], total: 0 }) }));
    expect(await screen.findByText(de.assets.depreciationRun.empty.title)).toBeInTheDocument();
  });

  it('surfaces a transport failure with a retry', async () => {
    renderSurface(baseCanned({ asset_depreciation_run_list: reject('boom', {}, 500) }));
    expect(await screen.findByText(de.assets.depreciationRun.error.transport)).toBeInTheDocument();
  });
});

describe('AssetDepreciationRuns, a draft that waits', () => {
  it('a draft whose asset was disposed since it was calculated shows the stale mark and cannot be posted', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(
      baseCanned({
        asset_depreciation_run_list: ok({ runs: [DRAFT_RUN, POSTED_RUN], total: 2 }),
        asset_depreciation_run_get: ok({
          run: DRAFT_RUN,
          lines: [
            { id: 'adline_1', assetId: 'as_1', assetNumber: 'FA-0001', amountRappen: 30_000, accumulatedBeforeRappen: 0, accumulatedAfterRappen: 30_000, nbvAfterRappen: 970_000, isFinal: false },
            { id: 'adline_9', assetId: 'as_9', assetNumber: 'FA-0009', amountRappen: 70_000, accumulatedBeforeRappen: 70_000, accumulatedAfterRappen: 140_000, nbvAfterRappen: 4_060_000, isFinal: false },
          ],
          stale: true,
          staleReason: 'asset_terminal',
          staleAssetIds: ['as_9'],
        }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await screen.findByText('März 2026');
    // The row's open control is named "<label>: <open>" (DataTable), so match its start.
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.depreciationRun.rowOpen.replace('{period}', 'März 2026')}`) }));
    expect(await screen.findByText(de.assets.depreciationRun.stale.mark)).toBeInTheDocument();
    const reason = de.assets.depreciationRun.stale.reason.replace('{assets}', 'FA-0009');
    const post = screen.getByRole('button', { name: de.assets.depreciationRun.post });
    expect(post).toBeDisabled();
    expect(post).toHaveAttribute('title', reason);
    expect(post).toHaveAccessibleDescription(expect.stringContaining(reason));
    await user.click(post);
    expect(asked.some((a) => a.action === 'asset_depreciation_run_post')).toBe(false);
  });

  it('Verbuchen from a draft row menu reads the run first: a stale draft opens with its mark, never the confirm', async () => {
    const STALE_GET = ok({
      run: DRAFT_RUN,
      lines: [{ id: 'adline_9', assetId: 'as_9', assetNumber: 'FA-0009', amountRappen: 70_000, accumulatedBeforeRappen: 70_000, accumulatedAfterRappen: 140_000, nbvAfterRappen: 4_060_000, isFinal: false }],
      stale: true,
      staleReason: 'asset_terminal',
      staleAssetIds: ['as_9'],
    });
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: [DRAFT_RUN], total: 1 }), asset_depreciation_run_get: STALE_GET }), asked);
    const user = userEvent.setup();
    await screen.findByText('März 2026');
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf März 2026' }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.depreciationRun.post }));
    expect(await screen.findByText(de.assets.depreciationRun.stale.mark)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(asked.some((a) => a.action === 'asset_depreciation_run_post')).toBe(false);
  });

  it('Verbuchen from a fresh draft row menu opens the confirm', async () => {
    renderSurface(baseCanned({ asset_depreciation_run_list: ok({ runs: [DRAFT_RUN], total: 1 }), asset_depreciation_run_get: ok({ run: DRAFT_RUN, lines: [], stale: false, staleReason: null, staleAssetIds: [] }) }));
    const user = userEvent.setup();
    await screen.findByText('März 2026');
    await user.click(screen.getByRole('button', { name: 'Aktionen für den Lauf März 2026' }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.depreciationRun.post }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  });
});

