/**
 * J04, the Inventory -> Cycle Counts / Inventur surface. The suite follows the Studio discipline: a
 * transport answers `whoami`, the session list and the session report, and copy is read from the
 * message fragment, never typed here. The money-path claim the UI must not break is that a count goes
 * through `inventory_stocktake_count` and a commit through `inventory_stocktake_commit`.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import CycleCounts from './index';
import { bookToday } from '../../lib/bookDay';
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

const SESSION = (over: Record<string, unknown> = {}) => ({
  id: 'cyc_1',
  type: 'full',
  status: 'open',
  freezeAt: '2026-04-01',
  blindCount: false,
  progressPct: 0,
  totalLines: 1,
  countedLines: 0,
  reviewRequiredLines: 0,
  inventarDocumentId: null,
  notes: null,
  ...over,
});

const LINE = (over: Record<string, unknown> = {}) => ({
  id: 'ln_1',
  itemId: 'it_1',
  itemName: 'Widget',
  locationId: 'loc_a',
  locationName: 'Lager A',
  bookQty: 10,
  countedQty: null,
  varianceQty: null,
  status: 'pending',
  ...over,
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_master_data']),
  inventory_stocktake_list: ok({ sessions: [SESSION()], legacy: [] }),
  inventory_stocktake_report: ok({ session: SESSION(), lines: [LINE()], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } }),
});

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/cycle-counts') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <CycleCounts />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** D152 rule 5: a session opens by the person's act. Click it in the list, as the person would. */
async function openSession(type: string = de.cycleCounts.type.full) {
  await userEvent.click(await screen.findByRole('row', { name: new RegExp(`^${type}`) }));
}

describe('CycleCounts, the stocktake surface', () => {
  it('lists a session and shows its frozen line with book quantity', async () => {
    renderSurface(baseCanned());
    // The session badge renders (full Inventur, open).
    expect(await screen.findAllByText(de.cycleCounts.status.open)).not.toHaveLength(0);
    await openSession();
    // The detail line shows the frozen book quantity (not a blind hide).
    await waitFor(() => expect(screen.getByText('Widget')).toBeInTheDocument());
    expect(screen.getByText('10')).toBeInTheDocument();
  });

  it('records a count through inventory_stocktake_count', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_stocktake_count = ok({ session: SESSION({ progressPct: 100 }), updatedLines: [LINE({ countedQty: 12, status: 'review_required' })] });
    renderSurface(canned, asked);

    await openSession();
    await screen.findByText('Widget');
    await userEvent.type(screen.getByLabelText(de.cycleCounts.col.counted, { selector: ':not(th)' }), '12');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.saveCount }));

    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_stocktake_count')).toBe(true));
    const call = asked.find((a) => a.action === 'inventory_stocktake_count');
    expect(call?.input.sessionId).toBe('cyc_1');
    const lines = call?.input.lines as Array<{ itemId: string; countedQty: number }>;
    expect(lines[0].countedQty).toBe(12);
    expect(lines[0].itemId).toBe('it_1');
    expect(typeof call?.input.idempotencyKey).toBe('string');
    // US-J04.11: the Studio guesses no day; the engine asks where it matters.
    expect('countedOn' in (call?.input ?? {})).toBe(false);
  });

  it('when the engine asks for the day, the person names it and it is sent (US-J04.11)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_stocktake_count = { status: 200, body: { ok: false, error: 'count_day_needed', field: 'countedOn' } } as RestResponse;
    renderSurface(canned, asked);
    await openSession();
    await screen.findByText('Widget');
    await userEvent.type(screen.getByLabelText(de.cycleCounts.col.counted, { selector: ':not(th)' }), '12');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.saveCount }));
    expect(await screen.findByText(de.cycleCounts.errors.count_day_needed)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(de.cycleCounts.countedOn), '01.04.2026');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.saveCount }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_stocktake_count').at(-1)?.input.countedOn).toBe('2026-04-01'));
  });

  it('a late movement on or before the freeze says to start a new count, one after it to count again', async () => {
    for (const [lines, text] of [[[{ lineId: 'ln_1' }], de.cycleCounts.errors.count_book_changed_before], [[{ lineId: 'ln_1', movedQtyNow: -3 }], de.cycleCounts.errors.count_book_changed], [[{ lineId: 'ln_1', countsAgree: false }], de.cycleCounts.errors.count_book_changed]] as const) {
      const canned = baseCanned();
      canned.inventory_stocktake_commit = { status: 200, body: { ok: false, error: 'count_book_changed', lines } } as RestResponse;
      const shown = renderSurface(canned);
      await openSession();
      await screen.findByText('Widget');
      await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.commit }));
      const dialog = await screen.findByRole('alertdialog');
      await userEvent.click(within(dialog).getByRole('button', { name: de.cycleCounts.commit }));
      expect(await screen.findByText(text)).toBeInTheDocument();
      shown.unmount();
    }
  });

  it('asks for no day when the count is of today, and shows what moved only where something did', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_list = ok({ sessions: [SESSION({ freezeAt: bookToday() })], legacy: [] });
    canned.inventory_stocktake_report = ok({ session: SESSION({ freezeAt: bookToday() }), lines: [LINE({ countedQty: 10, movedQty: 0, varianceQty: 0 })] });
    const today = renderSurface(canned);
    await openSession();
    await screen.findByText('Widget');
    expect(screen.queryByLabelText(de.cycleCounts.countedOn)).toBeNull();
    expect(screen.queryByText(de.cycleCounts.col.moved)).toBeNull();
    today.unmount();

    const other = baseCanned();
    other.inventory_stocktake_report = ok({ session: SESSION(), lines: [LINE({ countedQty: 7, movedQty: -3, varianceQty: 0, status: 'approved' })] });
    renderSurface(other);
    await openSession();
    expect(await screen.findByText(de.cycleCounts.col.moved)).toBeInTheDocument();
    expect(screen.getByText('-3')).toBeInTheDocument();
  });

  it('commit opens a confirm and fires inventory_stocktake_commit ONLY after the operator confirms (C4)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    // A counted variance line, so the consequence sentence reports a real adjustment count.
    canned.inventory_stocktake_report = ok({
      session: SESSION({ status: 'review' }),
      lines: [LINE({ countedQty: 12, varianceQty: 2, status: 'approved' })],
      totals: { over: 2, under: 0, absVariance: 2, exceedingThreshold: 0 },
    });
    canned.inventory_stocktake_commit = ok({ session: SESSION({ status: 'committed' }), movementIds: ['mv_1'], movementsMinted: 1 });
    renderSurface(canned, asked);

    await openSession();
    await screen.findByText('Widget');
    // The commit writes quantity movements with no ledger reach, so it is never the money tint (K-08,
    // the C2 money critic, F5): secondary beside the header's primary, primary in its confirm.
    const opener = screen.getByRole('button', { name: de.cycleCounts.commit });
    expect(opener).toHaveClass('btn--secondary');
    expect(opener).not.toHaveClass('btn--accent');
    // First click opens the alertdialog and posts NOTHING.
    await userEvent.click(opener);
    expect(await screen.findByText(de.cycleCounts.confirm.commitTitle)).toBeInTheDocument();
    // The dialog carries the statutory consequence sentence (full Inventur -> Bestandesnachweis OR 958c).
    expect(screen.getByText(/Bestandesnachweis nach OR 958c/)).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'inventory_stocktake_commit')).toBe(false);

    // Confirm in the dialog: now, and only now, the commit fires.
    const dialog = screen.getByRole('alertdialog');
    const confirmCommit = within(dialog).getByRole('button', { name: de.cycleCounts.commit });
    expect(confirmCommit).toHaveClass('btn--primary');
    expect(confirmCommit).not.toHaveClass('btn--accent');
    await userEvent.click(confirmCommit);
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_stocktake_commit')).toBe(true));
    const call = asked.find((a) => a.action === 'inventory_stocktake_commit');
    expect(call?.input.sessionId).toBe('cyc_1');
    expect(typeof call?.input.idempotencyKey).toBe('string');
  });

  it('cancel opens a confirm and fires inventory_stocktake_cancel ONLY after the operator confirms', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_stocktake_cancel = ok({ session: SESSION({ status: 'cancelled' }) });
    renderSurface(canned, asked);

    await openSession();
    await screen.findByText('Widget');
    // First click opens the alertdialog and cancels NOTHING.
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.cancel }));
    expect(await screen.findByText(de.cycleCounts.confirm.cancelTitle)).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'inventory_stocktake_cancel')).toBe(false);

    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: de.cycleCounts.cancel }));
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_stocktake_cancel')).toBe(true));
    const call = asked.find((a) => a.action === 'inventory_stocktake_cancel');
    expect(call?.input.sessionId).toBe('cyc_1');
  });

  it('a count opened through the stock verbs stands here while it waits and is cancelled with their verb (D334)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    // The shape `mapLegacy` and its line read answer.
    const old = (id: string, status: string) => ({ id, type: 'full', status, freezeAt: '2026-12-31', warehouseId: null, locationId: null, inventarDocumentId: null, committedAt: null, committedBy: null, legacy: true });
    let status = 'open';
    canned.inventory_stocktake_list = () => ok({ sessions: [], legacy: [old('stk_1', status), old('stk_0', 'committed')] });
    canned.inventory_stocktake_get = ok({ session: old('stk_1', 'open'), lines: [{ id: 'sl_1', itemId: 'it_1', itemName: 'Widget', locationId: 'loc_a', locationName: 'Lager A', bookQty: 10, countedQty: 9, varianceQty: -1, status: 'counted' }], legacy: true });
    canned.stock_stocktake_cancel = () => {
      status = 'cancelled';
      return ok({ session: { id: 'stk_1', status } });
    };
    renderSurface(canned, asked);

    await openSession(de.cycleCounts.type.stock);
    await screen.findByText('Widget');
    expect(screen.getAllByRole('row', { name: new RegExp(`^${de.cycleCounts.type.stock}`) })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: de.cycleCounts.commit })).toBeNull();
    expect(screen.queryByRole('button', { name: de.cycleCounts.saveCount })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.cancel }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: de.cycleCounts.cancel }));
    await waitFor(() => expect(screen.queryByText('Widget')).toBeNull());
    expect(asked.find((a) => a.action === 'stock_stocktake_cancel')?.input).toMatchObject({ sessionId: 'stk_1', idempotencyKey: expect.any(String) });
    expect(asked.some((a) => a.action === 'inventory_stocktake_cancel')).toBe(false);
  });

  it('dismissing the commit confirm posts nothing', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);

    await openSession();
    await screen.findByText('Widget');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.commit }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: de.cycleCounts.confirm.back }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(asked.some((a) => a.action === 'inventory_stocktake_commit')).toBe(false);
  });

  it('surfaces uncounted_or_unapproved_lines with the surface-scoped message after confirm', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_commit = reject('uncounted_or_unapproved_lines', { lines: [] });
    renderSurface(canned);

    await openSession();
    await screen.findByText('Widget');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.commit }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: de.cycleCounts.commit }));
    expect(await screen.findByText(de.cycleCounts.errors.uncounted_or_unapproved_lines)).toBeInTheDocument();
  });

  it('approves the figures on the screen, and shows the new one when somebody counted again', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_report = ok({ session: SESSION({ status: 'review', reviewRequiredLines: 1 }), lines: [LINE({ countedQty: 9, varianceQty: -1, status: 'review_required' })], totals: { over: 0, under: 1, absVariance: 1, exceedingThreshold: 1 } });
    canned.inventory_stocktake_approve_lines = reject('count_changed', { lines: [] });
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(canned, asked);

    await openSession();
    const reads = () => asked.filter((a) => a.action === 'inventory_stocktake_report').length;
    const button = await screen.findByRole('button', { name: de.cycleCounts.approveAll });
    const before = reads();
    await userEvent.click(button);
    expect(await screen.findByText(de.cycleCounts.errors.count_changed)).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'inventory_stocktake_approve_lines')?.input.seen).toEqual([{ lineId: LINE({}).id, countedQty: 9 }]);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('hides the book column on a blind session until review', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_list = ok({ sessions: [SESSION({ blindCount: true })], legacy: [] });
    canned.inventory_stocktake_report = ok({ session: SESSION({ blindCount: true }), lines: [LINE({ bookQty: null })], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } });
    renderSurface(canned);

    await openSession();
    await screen.findByText('Widget');
    // The Book column header is absent while blind + open.
    expect(screen.queryByText(de.cycleCounts.col.book)).not.toBeInTheDocument();
  });
});

describe('CycleCounts, a list never opens itself (D152 rules 5 and 2)', () => {
  const two = (): Canned => ({
    ...baseCanned(),
    inventory_stocktake_list: ok({ sessions: [SESSION(), SESSION({ id: 'cyc_2', type: 'cycle', status: 'committed', progressPct: 100 })], legacy: [] }),
    inventory_stocktake_report: (input) =>
      input.sessionId === 'cyc_2'
        ? ok({ session: SESSION({ id: 'cyc_2', type: 'cycle', status: 'committed', progressPct: 100 }), lines: [LINE({ countedQty: 9, varianceQty: -1, status: 'approved' })], totals: { over: 0, under: 1, absVariance: 1, exceedingThreshold: 0 } })
        : ok({ session: SESSION(), lines: [LINE()], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } }),
  });

  it('selects nothing on load: no current session, no detail, no report read, the list takes the width', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const { container } = renderSurface(two(), asked);
    await screen.findByRole('row', { name: new RegExp(`^${de.cycleCounts.type.cycle}`) });
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
    expect(screen.queryByRole('region', { name: de.cycleCounts.detailLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.cycleCounts.commit })).not.toBeInTheDocument();
    for (const toggle of screen.getAllByRole('button', { name: /^Details zu / })) {
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
    expect(asked.some((a) => a.action === 'inventory_stocktake_report')).toBe(false);
  });

  it('opens the session a deep link names (?focus=)', async () => {
    renderSurface(two(), undefined, '/cycle-counts?focus=cyc_2');
    const item = await screen.findByRole('row', { name: new RegExp(`^${de.cycleCounts.type.cycle}`) });
    await waitFor(() => expect(item).toHaveAttribute('aria-current', 'true'));
    expect(await screen.findByRole('region', { name: de.cycleCounts.detailLabel })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: new RegExp(`^${de.cycleCounts.type.full}`) })).not.toHaveAttribute('aria-current');
  });

  it('a click opens an open session with its actions, a second click closes it', async () => {
    renderSurface(two());
    await openSession();
    expect(await screen.findByRole('button', { name: de.cycleCounts.commit })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: de.cycleCounts.cancel })).toBeInTheDocument();
    // Rule 2: no line waits for review, so there is nothing to approve and no grey button saying so.
    expect(screen.queryByRole('button', { name: de.cycleCounts.approveAll })).not.toBeInTheDocument();
    await openSession();
    await waitFor(() => expect(screen.queryByRole('region', { name: de.cycleCounts.detailLabel })).not.toBeInTheDocument());
  });

  it('a session with lines waiting for review offers the approve, enabled', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_report = ok({
      session: SESSION({ status: 'review', reviewRequiredLines: 1 }),
      lines: [LINE({ countedQty: 12, varianceQty: 2, status: 'review_required' })],
      totals: { over: 2, under: 0, absVariance: 2, exceedingThreshold: 1 },
    });
    renderSurface(canned);
    await openSession();
    expect(await screen.findByRole('button', { name: de.cycleCounts.approveAll })).not.toBeDisabled();
  });

  it('a committed ("Gebucht") session hides Markierte freigeben, Buchen and abbrechen instead of disabling them', async () => {
    renderSurface(two());
    await openSession(de.cycleCounts.type.cycle);
    expect(await screen.findByText(de.cycleCounts.committedBanner, { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.cycleCounts.approveAll })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.cycleCounts.commit })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.cycleCounts.cancel })).not.toBeInTheDocument();
  });
});

describe('CycleCounts, a late detail read never lands under another session (critic F1)', () => {
  it('open A, close it mid-read, open B: A\'s late report is dropped and B shows its own lines', async () => {
    let releaseA: (r: RestResponse) => void = () => undefined;
    const slowA = new Promise<RestResponse>((r) => {
      releaseA = r;
    });
    let releaseB: (r: RestResponse) => void = () => undefined;
    const slowB = new Promise<RestResponse>((r) => {
      releaseB = r;
    });
    const canned: Canned = {
      ...baseCanned(),
      inventory_stocktake_list: ok({ sessions: [SESSION(), SESSION({ id: 'cyc_2', type: 'cycle' })], legacy: [] }),
      inventory_stocktake_report: ((input: Record<string, unknown>) => (input.sessionId === 'cyc_1' ? slowA : slowB)) as unknown as CannedHandler,
    };
    renderSurface(canned);
    await openSession();
    await openSession(); // closed again before A's report returns
    await act(async () => {
      releaseA(ok({ session: SESSION(), lines: [LINE()], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } }));
      await slowA;
    });
    await openSession(de.cycleCounts.type.cycle);
    // B's read is still in flight: A's session (its Vollinventur heading, its actions) must not stand
    // under B's pill.
    expect(screen.queryByRole('heading', { name: new RegExp(de.cycleCounts.type.full) })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.cycleCounts.commit })).not.toBeInTheDocument();
    await act(async () => {
      releaseB(ok({ session: SESSION({ id: 'cyc_2', type: 'cycle' }), lines: [LINE({ id: 'ln_2', itemName: 'Gadget' })], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } }));
      await slowB;
    });
    expect(await screen.findByText('Gadget')).toBeInTheDocument();
    expect(screen.queryByText('Widget')).not.toBeInTheDocument();
  });
});

describe('US-J04.9, two people count the same shelf', () => {
  const two = (line: Record<string, unknown>): Canned => ({
    ...baseCanned(),
    inventory_stocktake_report: ok({ session: SESSION({ countsPerLine: 2 }), lines: [LINE(line)] }),
    inventory_stocktake_count: ok({}),
  });

  it('says how many have counted, not what, and counts for the person signed in', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(two({ countsTaken: 1 }), asked);
    await openSession();
    expect(await screen.findByText('1 von 2')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('spinbutton', { name: de.cycleCounts.col.counted }), '9');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.saveCount }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_stocktake_count')?.input).toMatchObject({ lines: [{ countedQty: 9 }] }));
    expect(asked.find((a) => a.action === 'inventory_stocktake_count')?.input).not.toHaveProperty('countedBy');
  });

  it('names both figures when they differ', async () => {
    renderSurface(two({ countsTaken: 2, countsDiffer: true, counts: [{ countedBy: 'Vera', qty: 9 }, { countedBy: 'Beat', qty: 10 }] }));
    await openSession();
    expect((await screen.findByText('9 / 10')).closest('[tabindex="0"]')).toHaveAccessibleDescription('Vera 9, Beat 10. Eine weitere Zählung entscheidet.');
  });

  it('a lot is counted as that lot', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface({ ...baseCanned(), inventory_stocktake_count: ok({}), inventory_stocktake_report: ok({ session: SESSION(), lines: [LINE({ lotId: 'lot_7', lotNumber: 'C-7' })] }) }, asked);
    await openSession();
    expect(await screen.findByText('C-7')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('spinbutton', { name: de.cycleCounts.col.counted }), '4');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.saveCount }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_stocktake_count')?.input).toMatchObject({ lines: [{ lotId: 'lot_7', countedQty: 4 }] }));
    expect(asked.find((a) => a.action === 'inventory_stocktake_count')?.input).not.toHaveProperty('countedBy');
  });
});

describe('CycleCounts, a half-typed new count (D315)', () => {
  it('is there again after the page changed, and the form opens empty once saved', async () => {
    const canned = baseCanned();
    canned.inventory_stocktake_create = ok({ session: SESSION() });
    const open = async () => {
      const page = renderSurface(canned);
      await screen.findByRole('row', { name: new RegExp(`^${de.cycleCounts.type.full}`) });
      await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.new }));
      return { page, notes: screen.getByLabelText(de.cycleCounts.form.notes) };
    };
    let form = await open();
    await userEvent.type(form.notes, 'Jahresende');
    form.page.unmount();
    form = await open();
    expect(form.notes).toHaveValue('Jahresende');
    await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.create }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    form.page.unmount();
    expect((await open()).notes).toHaveValue('');
  });

  it('keeps its day: the second save after a lost answer is the first one again, a day later', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-14T10:00:00Z') });
    try {
      const sent: Array<Record<string, unknown>> = [];
      const canned = baseCanned();
      canned.inventory_stocktake_create = (input: Record<string, unknown>) => {
        sent.push(input);
        return { status: 500, body: { ok: false, error: 'transport_error' } };
      };
      const save = async (times: number) => {
        const page = renderSurface(canned);
        await screen.findByRole('row', { name: new RegExp(`^${de.cycleCounts.type.full}`) });
        await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.new }));
        if (times === 1) await userEvent.type(screen.getByLabelText(de.cycleCounts.form.notes), 'Jahresende');
        await userEvent.click(screen.getByRole('button', { name: de.cycleCounts.create }));
        await waitFor(() => expect(sent).toHaveLength(times));
        page.unmount();
      };
      await save(1);
      vi.setSystemTime(new Date('2026-07-15T10:00:00Z'));
      await save(2);
      expect(Object.values(sent[0] ?? {})).toContain('2026-07-14');
      expect(sent[1]).toEqual(sent[0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('CycleCounts, the two lists', () => {
  const head = (table: HTMLElement, key: string) => table.querySelector<HTMLElement>(`thead th[data-col-key="${key}"]`);
  it('the counts sort by day; a count of the stock verbs has no figures and comes last', async () => {
    const user = userEvent.setup();
    renderSurface({ ...baseCanned(), inventory_stocktake_list: ok({ sessions: [SESSION({ id: 'a', freezeAt: '2037-10-01', totalLines: 9 }), SESSION({ id: 'b', type: 'cycle', freezeAt: '2037-02-01', totalLines: 100 })], legacy: [] }) });
    const table = await screen.findByRole('table', { name: de.cycleCounts.listLabel });
    const days = () => within(table).getAllByRole('row').slice(1).map((r) => r.querySelector('[data-col="freeze"]')?.textContent);
    await user.click(within(head(table, 'freeze')!).getByRole('button', { name: new RegExp(`^${de.cycleCounts.freeze}`) }));
    expect(days()).toEqual(['01.02.2037', '01.10.2037']);
    await user.click(within(head(table, 'lines')!).getAllByRole('button')[0]!);
    expect(days()).toEqual(['01.10.2037', '01.02.2037']);
  });

  it('the lines sort and hide none, and only the place may be taken off: «Buchen» takes them all', async () => {
    const user = userEvent.setup();
    renderSurface({ ...baseCanned(), inventory_stocktake_report: ok({ session: SESSION({ status: 'review' }), lines: [LINE({ bookQty: 9 }), LINE({ id: 'ln_2', itemName: 'Mutter', bookQty: 100 })], totals: { over: 0, under: 0, absVariance: 0, exceedingThreshold: 0 } }) });
    await openSession();
    const lines = await screen.findByRole('table', { name: de.cycleCounts.detailLabel });
    await within(lines).findByText('Mutter');
    await user.type(within(lines).getAllByRole('spinbutton')[1]!, '7');
    await user.click(within(head(lines, 'item')!).getAllByRole('button')[0]!);
    expect(within(lines).getAllByRole('spinbutton').map((f) => (f as HTMLInputElement).value)).toEqual(['7', '']);
    expect(lines.querySelector('.hf-funnel, [aria-haspopup="dialog"]')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Ansicht/ }));
    const box = (key: string) => document.querySelector(`[data-list="count-lines"] [data-column="${key}"] [role="checkbox"]`);
    await waitFor(() => expect(box('location')).not.toBeNull());
    expect(['item', 'location', 'book', 'counted', 'variance', 'status', 'actions'].filter((key) => box(key)?.getAttribute('aria-disabled') !== 'true')).toEqual(['location']);
  });
});
