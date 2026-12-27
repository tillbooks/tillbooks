/**
 * J06, the Inventory -> Bestandesbewertung & Abstimmung surface. The suite follows the Studio
 * discipline: a transport answers `whoami` and the reads, loading is asserted through the rendered
 * table, copy is read from the message fragment (never typed here), and every write is proven by the
 * action the transport was ASKED for, including the generated idempotency key.
 */
import { describe, it, expect } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import ValuationRuns from './index';
import de from './messages.de-CH.json';
import lager from '../Inventory/messages.de-CH.json';
import shell from '../../i18n/de-CH.json';
import stock from '../Inventory/messages.en.json';
import valuation from '../InventoryValuation/messages.de-CH.json';
import { stockRefusal } from './ChangeReasons';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const RUN = (over: Record<string, unknown> = {}) => ({
  id: 'run_1',
  asOf: '2026-03-31',
  period: '2026-03',
  method: 'weighted_average',
  status: 'posted',
  totalValueRappen: 18000,
  deltaRappen: 18000,
  lineCount: 1,
  journalEntryId: 'e1',
  isOpening: false,
  ...over,
});

const DRAFT_LINE = {
  id: 'l1',
  itemId: 'it_1',
  itemName: 'Widget',
  locationId: 'loc_a',
  qty: 12,
  unitCostRappen: 1500,
  valueRappen: 18000,
  controlAccountId: 'acc_1200',
  isMarketWriteDown: false,
  writeDownRappen: 0,
};

/** One place of an item as `inventory_valuation_preview` values it. */
const PLACE = (over: Record<string, unknown> = {}) => ({
  itemId: 'it_1', itemName: 'Widget', qtyOnHand: 12, costedQty: 12, costValueMinor: 18000, totalValueMinor: 18000, writeDownMinor: 0, standingWriteDown: null, ...over,
});

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'post', 'cancel_bookings']),
  inventory_valuation_list: ok({ items: [RUN()], total: 1 }),
  inventory_valuation_create: ok({ run: RUN({ id: 'run_2', status: 'draft', deltaRappen: 18000 }), lines: [DRAFT_LINE] }),
  inventory_valuation_get: ok({ run: RUN({ id: 'run_2', status: 'draft', deltaRappen: 17000, stale: false }), lines: [DRAFT_LINE] }),
  inventory_valuation_preview: ok({ items: [PLACE()], totalValueMinor: 18000, totalWriteDownMinor: 0, givenValues: [], openWriteDowns: [] }),
  inventory_valuation_post: ok({ run: RUN({ id: 'run_2' }), journalEntryId: 'e2', deltaRappen: 18000 }),
  inventory_valuation_report: ok({
    source: 'live',
    totalValueRappen: 18000,
    byAccount: [{ accountId: 'acc_1200', valueRappen: 18000, lineCount: 1 }],
    lines: [DRAFT_LINE],
  }),
  inventory_reconciliation_report: ok({
    status: 'balanced',
    accounts: [{ accountId: 'acc_1200', subLedgerRappen: 18000, glBalanceRappen: 18000, deltaRappen: 0, status: 'balanced' }],
    balancedCount: 1,
    driftCount: 0,
    unpostedCount: 0,
  }),
});

function RouterState() {
  return <output data-testid="router-state">{JSON.stringify(useLocation().state)}</output>;
}

/** Another company is chosen in the shell, while the surface stays mounted. */
function OtherCompany() {
  const { setWorkspaceId } = useWorkspace();
  return <button onClick={() => setWorkspaceId('ws_next')}>to other company</button>;
}

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, state?: unknown, transport = fakeTransport(canned, asked)) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[{ pathname: '/inventory-valuation-runs', state }]}>
              <ValuationRuns />
              <OtherCompany />
              <RouterState />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('ValuationRuns, the J06 GL-link surface', () => {
  it('lists valuation runs with their status and value', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByTestId('runs-table')).toBeInTheDocument();
    // K-38: the as-of day reads TT.MM.JJJJ, never the ISO form.
    expect(screen.getByText('31.03.2026')).toBeInTheDocument();
    expect(screen.getByText(de.invRun.status.posted)).toBeInTheDocument();
    expect(screen.getAllByText("180.00").length).toBeGreaterThanOrEqual(1);
  });

  it('drafts a run, shows the review lines and the proposed adjustment, then posts it', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    await screen.findByTestId('runs-table');

    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));

    // The goods stay in sight beside the proposed value.
    expect(await screen.findByTestId('draft-review')).toBeInTheDocument();
    expect(screen.getByTestId('lower-values')).toHaveTextContent('Widget');
    const createCall = asked.find((a) => a.action === 'inventory_valuation_create');
    expect(typeof createCall?.input.idempotencyKey).toBe('string');
    expect(createCall?.input.asOf).toBeTruthy();

    // Posting is confirm-gated: the drawer's Post opens the alertdialog, and the post only leaves the
    // surface on the confirm. The confirm dialog reads its ARIA role from the Modal primitive.
    await userEvent.click(screen.getByTestId('post-run'));
    const confirm = await screen.findByTestId('confirm-post-run');
    expect(confirm).toBeInTheDocument();
    // The question names what is booked now, not what was calculated before another run came in.
    expect(screen.getByRole('alertdialog')).toHaveTextContent('CHF 170.00');
    await userEvent.click(confirm);
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(true));
    const postCall = asked.find((a) => a.action === 'inventory_valuation_post');
    expect(postCall?.input.runId).toBe('run_2');
    expect(typeof postCall?.input.idempotencyKey).toBe('string');
  });

  it('a draft out of date names no amount in the list and cannot be asked for', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_list = ok({ items: [RUN({ id: 'run_3', status: 'draft', deltaRappen: null, stale: true })], total: 1 });
    canned.inventory_valuation_get = ok({ run: RUN({ id: 'run_2', status: 'draft', deltaRappen: null, stale: true }), lines: [DRAFT_LINE] });
    renderSurface(canned);
    const table = await screen.findByTestId('runs-table');
    expect(table).not.toHaveTextContent('CHF 0.00');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    await userEvent.click(await screen.findByTestId('post-run'));
    // The refusal shows in the drawer the act is in, above «Berechnen».
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(lager.stock.error.stale_draft);
    expect(screen.queryByTestId('confirm-post-run')).toBeNull();
    expect(screen.getByTestId('calculate')).toBeEnabled();
  });

  it('names the write-downs to look at again, and blocks nothing', async () => {
    const canned = baseCanned();
    const said = { itemId: 'it_1', itemName: 'Widget', unitValueRappen: 600, since: '2025-12-31' };
    canned.inventory_valuation_create = ok({
      run: RUN({ id: 'run_2', status: 'draft' }), lines: [DRAFT_LINE], writeDownHints: [{ ...said, kind: 'review', since: '2026-06-30', valueFrom: '2025-12-31' }, { ...said, kind: 'goods_elsewhere', locationName: 'Aussenlager', leftQty: 1, coveredQty: 100 }],
    });
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const notes = await screen.findByTestId('write-down-notes');
    expect(notes.querySelectorAll('li')).toHaveLength(2);
    expect(notes).toHaveTextContent('Aussenlager: Noch 1 von 100');
    expect(notes).toHaveTextContent('31.12.2025');
    expect(notes).toHaveTextContent('CHF 6.00');
    expect(screen.getByTestId('post-run')).toBeEnabled();
  });

  it('says what stops the run and the way on when an older version left write-downs open', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_create = { status: 409, body: { ok: false, error: 'old_write_downs_open', asOf: '2026-12-31', openCount: 1, items: [] } };
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const said = within(screen.getByRole('dialog')).getByRole('alert');
    expect(said).toHaveTextContent('Bestätige zuerst, was die Artikel höchstens wert sind.');
    expect(said).toHaveTextContent('Dein Agent');
    expect(screen.queryByTestId('confirm-post-run')).toBeNull();
  });

  const TWICE = { amountRappen: -45000, booked: true, text: { 'de-CH': 'Fracht vom 15.11.2026, vom Lauf am 30.11.2026 doppelt gebucht', en: 'freight of 15.11.2026, booked twice by the run of 30.11.2026' } };

  it('names what a change is made of beside the goods, in the review and in the question before the post', async () => {
    const canned = baseCanned();
    const run = RUN({ id: 'run_2', status: 'draft', deltaRappen: 15000, stale: false, changeParts: [TWICE], laterRunAsOf: '2026-12-31' });
    canned.inventory_valuation_create = ok({ run, lines: [DRAFT_LINE] });
    canned.inventory_valuation_get = ok({ run, lines: [DRAFT_LINE] });
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const line = 'davon CHF -450.00: Fracht vom 15.11.2026, vom Lauf am 30.11.2026 doppelt gebucht';
    expect(await screen.findByTestId('draft-review')).toHaveTextContent(line);
    expect(screen.getByTestId('draft-review')).toHaveTextContent('Am 31.12.2026 steht schon ein Lauf.');
    await userEvent.click(screen.getByTestId('post-run'));
    await screen.findByTestId('confirm-post-run');
    expect(screen.getByRole('alertdialog')).toHaveTextContent(line);
  });

  it('a draft under a later run says which runs to reverse, newest first, and is not asked for', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    const runsToReverse = [{ runId: 'run_9', asOf: '2026-05-31' }, { runId: 'run_8', asOf: '2026-04-30' }];
    const run = RUN({ id: 'run_2', status: 'draft', deltaRappen: 15000, stale: false, laterRunAsOf: '2026-05-31', runsToReverse });
    canned.inventory_valuation_create = ok({ run, lines: [DRAFT_LINE] });
    canned.inventory_valuation_get = ok({ run, lines: [DRAFT_LINE] });
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const review = await screen.findByTestId('draft-review');
    expect(review).toHaveTextContent('Zuerst stornieren, in dieser Reihenfolge: 31.05.2026, 30.04.2026.');
    expect(review).not.toHaveTextContent('steht schon ein Lauf');
    await userEvent.click(screen.getByTestId('post-run'));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(shell.errors.later_run_booked.replace('{runs}', '31.05.2026, 30.04.2026'));
    expect(screen.queryByTestId('confirm-post-run')).toBeNull();
    expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(false);
  });

  /** A run of 31.01.2027 stands until it is reversed; a draft for an earlier day names it. */
  const underLater = (refusedAt: 'draft' | 'question' | 'post' = 'draft') => {
    const canned = lowerCanned();
    const make = canned.inventory_valuation_create as CannedHandler;
    const state = { stands: true };
    const runsToReverse = [{ runId: 'run_9', asOf: '2027-01-31' }];
    const named = (...at: string[]) => (state.stands && at.includes(refusedAt) ? { runsToReverse, laterRunAsOf: '2027-01-31' } : {});
    canned.inventory_valuation_create = (input) => {
      const { body } = make(input);
      return ok({ ...body, run: { ...(body as unknown as { run: object }).run, ...named('draft') } });
    };
    canned.inventory_valuation_get = () => ok({ run: RUN({ id: 'run_2', status: 'draft', stale: false, ...named('draft', 'question') }), lines: [] });
    canned.inventory_valuation_list = () => ok({ items: state.stands ? [RUN({ id: 'run_9', asOf: '2027-01-31' })] : [], total: 1 });
    canned.inventory_valuation_reverse = () => {
      state.stands = false;
      return ok({});
    };
    canned.inventory_valuation_post = () => (state.stands ? { status: 409, body: { ok: false, error: 'later_run_booked', runsToReverse } } : ok({ run: RUN({ id: 'run_2' }) }));
    return { canned, state };
  };
  const reverseLater = async (state: { stands: boolean }) => {
    await userEvent.click(within(screen.getByTestId('runs-table')).getByRole('button', { name: /31\.01\.2027/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.invRun.reverse }));
    await waitFor(() => expect(state.stands).toBe(false));
  };
  const typeForDecember = async (text: string) => {
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await setDay('31.12.2026');
    await userEvent.type(await screen.findByRole('textbox', { name: fieldName }), `${text}{Tab}`);
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
  };

  for (const refusedAt of ['draft', 'question', 'post'] as const) {
    it(`a value typed for a day under a later run is not lost (named first at the ${refusedAt}): the later one reversed, the run goes on with it`, async () => {
      const asked: Asked = [];
      const { canned, state } = underLater(refusedAt);
      renderSurface(canned, asked);
      await typeForDecember('12');
      await userEvent.click(screen.getByTestId('post-run'));
      if (refusedAt === 'post') await userEvent.click(await screen.findByTestId('confirm-post-run'));
      expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(shell.errors.later_run_booked.replace('{runs}', '31.01.2027'));
      expect(screen.getByRole('textbox', { name: fieldName })).toHaveValue('12');
      await userEvent.keyboard('{Escape}');
      // Opened once more only to look: it is there, and still there after that.
      await userEvent.click(screen.getByTestId('new-run'));
      expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12');
      await userEvent.keyboard('{Escape}');
      const posts = asked.filter((a) => a.action === 'inventory_valuation_post').length;
      await reverseLater(state);

      await userEvent.click(screen.getByTestId('new-run'));
      expect(screen.getByRole('textbox', { name: de.invRun.asOf })).toHaveValue('31.12.2026');
      expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12');
      expect(screen.queryByTestId('draft-review')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
      await userEvent.click(screen.getByTestId('calculate'));
      await userEvent.click(await screen.findByTestId('post-run'));
      await userEvent.click(await screen.findByTestId('confirm-post-run'));
      await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_valuation_post')).toHaveLength(posts + 1));
      expect(creates(asked).at(-1)?.input).toMatchObject({ asOf: '2026-12-31', netRealisableValues: { it_1: 1200 } });
      // Booked: the next run starts empty again.
      await userEvent.click(await screen.findByTestId('new-run'));
      expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('');
    });
  }

  it('a value changed after the draft named the later run is kept as well, for this company only', async () => {
    const { canned, state } = underLater();
    renderSurface(canned);
    await typeForDecember('12');
    const field = screen.getByRole('textbox', { name: fieldName });
    await userEvent.clear(field);
    await userEvent.type(field, '10');
    expect(screen.queryByTestId('draft-review')).toBeNull();
    await userEvent.keyboard('{Escape}');
    await reverseLater(state);
    await userEvent.click(screen.getByTestId('new-run'));
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('10');
    await userEvent.keyboard('{Escape}');
    // In another company nothing waits: empty, and an ordinary close keeps nothing there either.
    await userEvent.click(screen.getByText('to other company'));
    for (let open = 0; open < 2; open += 1) {
      await userEvent.click(await screen.findByTestId('new-run'));
      const other = await screen.findByRole('textbox', { name: fieldName });
      expect(other).toHaveValue('');
      await userEvent.type(other, '9{Tab}');
      await userEvent.keyboard('{Escape}');
    }
  });

  it('a draft that names no later run ends the wait', async () => {
    const { canned, state } = underLater();
    renderSurface(canned);
    await typeForDecember('12');
    await userEvent.keyboard('{Escape}');
    await reverseLater(state);
    await userEvent.click(screen.getByTestId('new-run'));
    await screen.findByRole('textbox', { name: fieldName });
    await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('new-run'));
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('');
  });

  it('a later run in a locked month: says which month to open, and names no run to reverse', async () => {
    const canned = baseCanned();
    const runsToReverse = [{ runId: 'run_9', asOf: '2026-05-31' }, { runId: 'run_8', asOf: '2026-04-30', periodLocked: true }];
    const run = RUN({ id: 'run_2', status: 'draft', deltaRappen: 0, stale: false, laterRunAsOf: '2026-05-31', runsToReverse });
    canned.inventory_valuation_create = ok({ run, lines: [DRAFT_LINE] });
    canned.inventory_valuation_get = ok({ run, lines: [DRAFT_LINE] });
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByTestId('draft-review')).toHaveTextContent(de.invRun.change.openFirst.replace('{runs}', '30.04.2026'));
    await userEvent.click(screen.getByTestId('post-run'));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(shell.errors.later_run_locked.replace('{runs}', '30.04.2026'));
    expect(alert).not.toHaveTextContent('31.05.2026');
  });

  it('who posts and may not cancel gets no way to reverse a run', async () => {
    renderSurface({ ...baseCanned(), whoami: whoamiWith(['read_master_data', 'post']) });
    const table = await screen.findByTestId('runs-table');
    expect(within(table).queryByRole('button', { name: /31\.03\.2026/ })).toBeNull();
  });

  it('a reversal refused under a later run names that run', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_reverse = { status: 409, body: { ok: false, error: 'later_run_booked', runsToReverse: [{ runId: 'run_8', asOf: '2026-04-30' }] } };
    renderSurface(canned);
    const table = await screen.findByTestId('runs-table');
    await userEvent.click(within(table).getByRole('button', { name: /31\.03\.2026/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.invRun.reverse }));
    expect(await screen.findByRole('alert')).toHaveTextContent(shell.errors.later_run_booked.replace('{runs}', '30.04.2026'));
  });

  it('asks about entries made by hand, says what an answer books, and calculates with it', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_valuation_create = {
      status: 409,
      body: {
        ok: false, error: 'stock_entries_open', deltaIfCountedRappen: 0, deltaIfBesideRappen: -45000,
        entries: [{ entryId: 'entry_9', date: '2026-12-10', amountRappen: -45000, description: 'Fracht korrigiert', accountNumber: '1200' }],
      },
    };
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const question = within(await screen.findByTestId('stock-entries-question'));
    expect(question.getByText(/Fracht korrigiert/)).toBeInTheDocument();
    const go = question.getByRole('button', { name: de.invRun.change.ask.calculate });
    expect(go).toBeDisabled();
    await userEvent.click(question.getByRole('radio', { name: de.invRun.change.ask.beside }));
    expect(screen.getByTestId('stock-entries-question')).toHaveTextContent('Zu buchende Anpassung CHF -450.00');
    await userEvent.click(question.getByRole('radio', { name: de.invRun.change.ask.counts }));
    expect(screen.getByTestId('stock-entries-question')).toHaveTextContent('Zu buchende Anpassung CHF 0.00');
    await userEvent.click(go);
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_valuation_create')).toHaveLength(2));
    expect(asked.filter((a) => a.action === 'inventory_valuation_create')[1]?.input.stockEntries).toEqual([{ entryId: 'entry_9', counts: true }]);
  });

  it('names the accounts of a book with several stock accounts, asks nothing, and keeps no earlier reconciliation beside it', async () => {
    const canned = baseCanned();
    const refusal = { status: 409, body: { ok: false, error: 'several_stock_accounts', accounts: [{ accountId: 'a', accountNumber: '1170', accountName: 'Vorsteuer', because: ['setting'] }, { accountId: 'b', accountNumber: '1200', accountName: 'Handelswaren', because: ['run'] }] } };
    canned.inventory_valuation_create = refusal;
    renderSurface(canned, []);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByText(/mehrere Lagerkonten: 1170 Vorsteuer, 1200 Handelswaren\./)).toHaveTextContent('von Hand');
    expect(screen.queryByTestId('stock-entries-question')).toBeNull();
  });

  // Followed without the first half, freight on a wrong account stands in the books twice (critic of round 6).
  it('every sentence that sends a person to a hand entry says what to take back first, and on which account to book', () => {
    const sentences = (messages: unknown) => {
      const found: string[] = [];
      const walk = (x: unknown): void => { if (typeof x === 'string') { if (x.includes('4200')) found.push(x); } else if (x !== null && typeof x === 'object') Object.values(x).forEach(walk); };
      walk(messages);
      return found.filter((s) => /von Hand gegen 4200|by hand against 4200/.test(s));
    };
    for (const [messages, first, where] of [
      [lager, /nimm eine Bewertung oder Landkosten auf einem falschen Konto zuerst zurück/i, 'nur auf einem Konto, das wirklich Ware führt'],
      [stock, /take back a valuation or landed costs on a wrong account first/i, 'only on an account that really holds goods'],
    ] as const) {
      const all = sentences(messages);
      expect(all).toHaveLength(3);
      for (const s of all) { expect(s).toMatch(first); expect(s).toContain(where); }
    }
  });

  it('says why a calculation with an answer in it is refused when nothing is in stock any more, never only that an input is wrong', () => {
    const refusal = { ok: false, error: 'invalid_input', field: 'stockEntries', reason: 'nothing_in_stock' } as unknown as Parameters<typeof stockRefusal>[0];
    expect(stockRefusal(refusal).error).toBe('stock_answer_not_needed');
    expect(stockRefusal({ ok: false, error: 'invalid_input' } as unknown as typeof refusal).error).toBe('invalid_input');
    expect(lager.stock.error.stock_answer_not_needed).toContain('Berechne neu');
    expect(stock.stock.error.stock_answer_not_needed).toContain('Calculate again');
  });

  it('says which account the setting should name, when the engine says that this alone is the way out', async () => {
    const canned = baseCanned();
    const run = { accountId: 'b', accountNumber: '1210', accountName: 'Filiale', because: ['run'] };
    canned.inventory_valuation_create = {
      status: 409,
      body: { ok: false, error: 'several_stock_accounts', settingShouldName: run, accounts: [{ accountId: 'a', accountNumber: '1200', accountName: 'Handelswaren', because: ['setting'] }, run] },
    };
    renderSurface(canned, []);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByText(/Führt 1210 Filiale deine ganze Ware, nenne es in der Einstellung/)).toBeInTheDocument();
  });

  it('names two accounts whose numbers look alike, with the way out of just that', async () => {
    const canned = baseCanned();
    const because = ['looks_alike'];
    canned.inventory_valuation_create = {
      status: 409,
      body: { ok: false, error: 'several_stock_accounts', accounts: [{ accountId: 'a', accountNumber: '1210', accountName: 'Filiale', because }, { accountId: 'b', accountNumber: '1210 ', accountName: 'Filiale alt', because }] },
    };
    renderSurface(canned, []);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByText(/sehen gleich aus: 1210 Filiale, 1210 Filiale alt\./)).toHaveTextContent('Archiviere');
  });

  it('keeps the first answer when the engine asks about another entry, and says a question is open in the reconciliation', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    const ask = (entryId: string) => ({
      status: 409,
      body: { ok: false, error: 'stock_entries_open', deltaIfCountedRappen: 0, deltaIfBesideRappen: 100, entries: [{ entryId, date: '2026-12-10', amountRappen: 100, description: entryId, accountNumber: '1200' }] },
    });
    canned.inventory_valuation_create = ask('entry_1');
    canned.inventory_reconciliation_report = {
      status: 200,
      body: { ok: true, status: 'drift', accounts: [{ accountId: 'acc_1', subLedgerRappen: 100, glBalanceRappen: 100, deltaRappen: 0, byHandRappen: 0, openEntries: 1, changeParts: [], status: 'drift' }] },
    };
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    const answer = async () => {
      const question = within(await screen.findByTestId('stock-entries-question'));
      await userEvent.click(question.getByRole('radio', { name: de.invRun.change.ask.counts }));
      await userEvent.click(question.getByRole('button', { name: de.invRun.change.ask.calculate }));
    };
    await screen.findByText(/entry_1/);
    canned.inventory_valuation_create = ask('entry_2');
    await answer();
    await screen.findByText(/entry_2/);
    await answer();
    const creates = () => asked.filter((a) => a.action === 'inventory_valuation_create');
    await waitFor(() => expect(creates()).toHaveLength(3));
    expect(creates()[2]?.input.stockEntries).toEqual([{ entryId: 'entry_1', counts: true }, { entryId: 'entry_2', counts: true }]);
    await userEvent.click(screen.getByRole('tab', { name: de.invRun.tab.reconciliation }));
    await userEvent.click(screen.getByTestId('run-recon'));
    expect(within(await screen.findByTestId('recon-result')).getByText(de.invRun.reconStatus.open)).toBeInTheDocument();
  });

  // J06 §11.10, OR 960c. An engine in miniature: 12 pieces that cost 15.00 in two places, valued with what the call gives.
  const lowerCanned = (standing: number | null = null): Canned => {
    const canned = baseCanned();
    const refusal = (given?: number): RestResponse | null =>
      given !== undefined && standing !== null && given > standing ? { status: 409, body: { ok: false, error: 'write_down_stands', itemId: 'it_1', unitValueMinor: standing } } : null;
    const given = (input: Record<string, unknown>) => (input.netRealisableValues as Record<string, number> | undefined)?.it_1;
    const unit = (v: number | undefined) => Math.min(v ?? standing ?? 1500, 1500);
    canned.inventory_valuation_preview = (input) => {
      const v = given(input);
      const place = (qty: number) => PLACE({ qtyOnHand: qty, costedQty: qty, costValueMinor: 1500 * qty, totalValueMinor: unit(v) * qty, writeDownMinor: (1500 - unit(v)) * qty, standingWriteDown: standing === null ? null : { unitValueMinor: standing } });
      const said = v === undefined ? [] : [{ itemId: 'it_1', itemName: 'Widget', givenUnitValueRappen: v, lowers: v < 1500, reason: v < 1500 ? null : 'value_not_below_cost' }];
      return refusal(v) ?? ok({ items: [place(8), place(4)], totalValueMinor: unit(v) * 12, givenValues: said });
    };
    canned.inventory_valuation_create = (input) => {
      const v = given(input);
      const line = (id: string, qty: number) => ({ ...DRAFT_LINE, id, qty, valueRappen: unit(v) * qty, writeDownRappen: (1500 - unit(v)) * qty });
      return refusal(v) ?? ok({ run: RUN({ id: 'run_2', status: 'draft', stale: false, totalValueRappen: unit(v) * 12, deltaRappen: unit(v) * 12 }), lines: [line('l1', 8), line('l2', 4)] });
    };
    canned.inventory_valuation_get = ok({ run: RUN({ id: 'run_2', status: 'draft', stale: false, deltaRappen: 14400 }), lines: [] });
    return canned;
  };
  const fieldName = de.invRun.lower.label.replace('{item}', 'Widget');
  const offColumn = { name: `${de.invRun.lower.writeDown} CHF` };
  type Asked = Array<{ action: string; input: Record<string, unknown> }>;
  const creates = (asked: Asked) => asked.filter((a) => a.action === 'inventory_valuation_create');
  const openRun = async (canned: Canned, asked?: Asked) => {
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    return screen.findByRole('textbox', { name: fieldName });
  };

  it('takes a lower value per item, shows the write-down before anything is drafted, and gives it to the run', async () => {
    const asked: Asked = [];
    const field = await openRun(lowerCanned(), asked);
    expect(screen.getByTestId('lower-values')).toHaveTextContent('12 × CHF 15.00');
    // Nothing is written down yet, so no column says so.
    expect(screen.queryByRole('columnheader', offColumn)).toBeNull();
    await userEvent.type(field, '12,00');
    await userEvent.tab();
    expect(await screen.findByRole('columnheader', offColumn)).toBeInTheDocument();
    expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00');
    expect(creates(asked)).toHaveLength(0);

    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByTestId('draft-review')).toHaveTextContent('CHF 144.00');
    expect(creates(asked)[0]?.input.netRealisableValues).toEqual({ it_1: 1200 });
    // The question before the post names the item and the amount of its places together, and is read out with the dialog.
    await userEvent.click(screen.getByTestId('post-run'));
    await screen.findByTestId('confirm-post-run');
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByTestId('written-down')).toHaveTextContent('Widget: CHF 36.00');
    expect(dialog).toHaveTextContent(`${de.invRun.asOf}: 31.03.2026`);
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')).toHaveTextContent('Widget: CHF 36.00');
  });

  it('a value changed after the draft takes the draft away: nothing is posted with a value nobody saw', async () => {
    const asked: Asked = [];
    await openRun(lowerCanned(), asked);
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByTestId('post-run')).toBeInTheDocument();
    expect(creates(asked)[0]?.input).not.toHaveProperty('netRealisableValues');
    await userEvent.type(screen.getByRole('textbox', { name: fieldName }), '12');
    expect(screen.queryByTestId('post-run')).toBeNull();
    expect(screen.queryByTestId('draft-review')).toBeNull();
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('post-run');
    expect(creates(asked)[1]?.input.netRealisableValues).toEqual({ it_1: 1200 });
  });

  it('another day puts the draft away: nothing is posted for a day it was not made for', async () => {
    await openRun(lowerCanned());
    await userEvent.click(screen.getByTestId('calculate'));
    expect(await screen.findByTestId('post-run')).toBeInTheDocument();
    const day = screen.getByRole('textbox', { name: de.invRun.asOf });
    await userEvent.clear(day);
    await userEvent.type(day, '30.11.2026{Tab}');
    expect(screen.queryByTestId('post-run')).toBeNull();
    expect(screen.queryByTestId('draft-review')).toBeNull();
  });

  it('a text that is no amount is named and stops the run instead of being left out', async () => {
    const field = await openRun(lowerCanned());
    await userEvent.type(field, '-5');
    expect(screen.getByText(de.invRun.lower.wrong)).toBeInTheDocument();
    expect(field).toBeInvalid();
    expect(screen.getByTestId('calculate')).toBeDisabled();
  });

  it('a value that lowers nothing says so beside the goods', async () => {
    await userEvent.type(await openRun(lowerCanned()), '15{Tab}');
    expect(await screen.findByTestId('lower-idle')).toHaveTextContent('Widget: Der Wert liegt nicht unter dem Einstand');
    expect(screen.queryByRole('columnheader', offColumn)).toBeNull();
  });

  it('the value that stands is in its field and is not sent again; lifting or emptying it says where that is done', async () => {
    const asked: Asked = [];
    const field = await openRun(lowerCanned(1200), asked);
    await waitFor(() => expect(field).toHaveValue('12.00'));
    expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00');
    await userEvent.clear(field);
    await userEvent.tab();
    const stands = de.invRun.lower.stands.replace('{item}', 'Widget');
    expect(await screen.findByText(stands)).toBeInTheDocument();
    expect(field).toHaveValue('12.00');
    await userEvent.clear(field);
    await userEvent.type(field, '14{Tab}');
    expect(await screen.findByText(stands)).toBeInTheDocument();
    // The goods stay in sight as they stand without it.
    expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00');
    await userEvent.clear(field);
    await userEvent.tab();
    await waitFor(() => expect(screen.queryByText(stands)).toBeNull());
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    expect(creates(asked)[0]?.input).not.toHaveProperty('netRealisableValues');
  });

  it('asks for a reason only when the company requires one, and gives it to the run', async () => {
    const asked: Asked = [];
    const canned = lowerCanned();
    const create = canned.inventory_valuation_create as CannedHandler;
    canned.inventory_valuation_create = (input) => (input.writeDownReason === undefined ? { status: 422, body: { ok: false, error: 'reason_required', field: 'writeDownReason' } } : create(input));
    await userEvent.type(await openRun(canned, asked), '12');
    expect(screen.queryByLabelText(valuation.invValuation.writeDownReason)).toBeNull();
    await userEvent.click(screen.getByTestId('calculate'));
    await userEvent.type(await screen.findByLabelText(valuation.invValuation.writeDownReason), 'Karton nass');
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    expect(creates(asked).at(-1)?.input).toMatchObject({ writeDownReason: 'Karton nass', netRealisableValues: { it_1: 1200 } });
  });

  const setDay = async (text: string) => {
    const day = screen.getByRole('textbox', { name: de.invRun.asOf });
    await userEvent.clear(day);
    await userEvent.type(day, `${text}{Tab}`);
  };

  it('what is typed for an item that is not there on another day has no say on it, and is back with its day', async () => {
    const asked: Asked = [];
    const canned = lowerCanned();
    const there = canned.inventory_valuation_preview as CannedHandler;
    const OTHER = PLACE({ itemId: 'it_2', itemName: 'Gadget' });
    canned.inventory_valuation_preview = (input) => {
      if (input.asOf !== '2026-06-30') return there(input);
      const gone = Object.entries((input.netRealisableValues ?? {}) as Record<string, number>).map(([itemId, v]) => ({ itemId, givenUnitValueRappen: v, lowers: false, reason: 'nothing_to_write_down' }));
      return ok({ items: [OTHER], givenValues: gone });
    };
    for (const typed of ['12', '12,-']) {
      const view = renderSurface(canned, asked);
      await screen.findByTestId('runs-table');
      await userEvent.click(screen.getByTestId('new-run'));
      await userEvent.type(await screen.findByRole('textbox', { name: fieldName }), typed);
      await setDay('30.06.2026');
      await screen.findByText('Gadget');
      expect(screen.queryByText(/it_1/)).toBeNull();
      expect(screen.getByTestId('lower-idle')).toHaveTextContent('Widget: Von diesem Artikel ist an diesem Datum nichts');
      expect(screen.queryByText(de.invRun.lower.wrong)).toBeNull();
      await userEvent.click(screen.getByTestId('calculate'));
      await screen.findByTestId('draft-review');
      expect(creates(asked).at(-1)?.input).not.toHaveProperty('netRealisableValues');
      await setDay('31.12.2026');
      expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue(typed);
      view.unmount();
    }
  });

  it('what the table takes off is what the run is given, also after a detour over a day with other goods', async () => {
    const asked: Asked = [];
    const canned = lowerCanned();
    const there = canned.inventory_valuation_preview as CannedHandler;
    canned.inventory_valuation_preview = (input) => (input.asOf === '2026-06-30' ? ok({ items: [PLACE({ itemId: 'it_2', itemName: 'Gadget' })], givenValues: [] }) : there(input));
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.type(await screen.findByRole('textbox', { name: fieldName }), '12{Tab}');
    await setDay('30.06.2026');
    await userEvent.type(await screen.findByRole('textbox', { name: /Gadget/ }), '10{Tab}');
    await setDay('31.12.2026');
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12');
    await waitFor(() => expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00'));
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    expect(creates(asked).at(-1)?.input.netRealisableValues).toEqual({ it_1: 1200 });
    expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00');
  });

  it('a press that never leaves the field, as a screen reader makes it, shows the figures of the draft too', async () => {
    const asked: Asked = [];
    await openRun(lowerCanned(), asked);
    fireEvent.change(screen.getByRole('textbox', { name: fieldName }), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    expect(creates(asked).at(-1)?.input.netRealisableValues).toEqual({ it_1: 1200 });
    await waitFor(() => expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00'));
  });

  it('pieces without a cost are not shown as if they had one', async () => {
    const canned = lowerCanned();
    canned.inventory_valuation_preview = ok({ items: [PLACE({ qtyOnHand: 12, costedQty: 8, uncostedQty: 4, costValueMinor: 12000, totalValueMinor: 12000 })], givenValues: [] });
    await openRun(canned);
    expect(screen.getByTestId('lower-values')).toHaveTextContent('8 × CHF 15.00, 4 ohne Einstandspreis');
  });

  for (const late of ['inventory_valuation_create', 'inventory_valuation_get']) it(`an answer (${late}) asked for before the drawer was closed never lands in the next one`, async () => {
    const canned = lowerCanned();
    const plain = fakeTransport(canned);
    let answer: () => void = () => {};
    renderSurface(canned, undefined, undefined, async (action, input, ...rest) => {
      if (action === late) await new Promise<void>((go) => (answer = go));
      return plain(action, input, ...rest);
    });
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.type(await screen.findByRole('textbox', { name: fieldName }), '12');
    await userEvent.click(screen.getByTestId('calculate'));
    if (late === 'inventory_valuation_get') await userEvent.click(await screen.findByTestId('post-run'));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('new-run'));
    await act(async () => answer());
    await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
    expect(screen.getByRole('textbox', { name: fieldName })).toHaveValue('');
    expect(screen.queryByTestId('post-run')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('an earlier read that answers late never replaces a later one, and another company starts with empty fields', async () => {
    const canned = lowerCanned();
    const plain = fakeTransport(canned);
    const held: Array<() => void> = [];
    renderSurface(canned, undefined, undefined, async (action, input, ...rest) => {
      const first = action === 'inventory_valuation_preview' && (input?.netRealisableValues as Record<string, number> | undefined)?.it_1 === 1200;
      if (first) await new Promise<void>((go) => held.push(go));
      return plain(action, input, ...rest);
    });
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    const field = await screen.findByRole('textbox', { name: fieldName });
    await userEvent.type(field, '12{Tab}');
    await userEvent.clear(field);
    await userEvent.type(field, '10{Tab}');
    await waitFor(() => expect(screen.getByTestId('lower-values')).toHaveTextContent('60.00'));
    await act(async () => held.forEach((go) => go()));
    expect(screen.getByTestId('lower-values')).toHaveTextContent('60.00');
    await userEvent.click(screen.getByText('to other company'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: fieldName })).toHaveValue(''));
  });

  const started = (text?: string, workspaceId = 'ws_test', reason = '') => ({ valuationRun: { workspaceId, asOf: '2026-12-31', ...(text === undefined ? {} : { lower: { itemId: 'it_1', itemName: 'Widget', text, reason } }) } });

  it('opens a run with the day, the value and the reason of the preview, only for the company it was started in', async () => {
    const asked: Asked = [];
    const first = renderSurface(lowerCanned(), asked, started('12,00', 'ws_test', 'Karton nass'));
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12,00');
    await waitFor(() => expect(screen.getByTestId('lower-values')).toHaveTextContent('36.00'));
    await userEvent.click(screen.getByTestId('calculate'));
    await waitFor(() => expect(creates(asked)[0]?.input).toMatchObject({ asOf: '2026-12-31', netRealisableValues: { it_1: 1200 }, writeDownReason: 'Karton nass' }));
    // Taken once: the page holds no start any more that a reload or a way back would open again.
    expect(screen.getByTestId('router-state')).toHaveTextContent('null');
    first.unmount();
    renderSurface(lowerCanned(), undefined, started('12', 'ws_other'));
    await screen.findByTestId('runs-table');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a recorded value carried to an earlier day is not stated again from the day it begins, unless it is typed here', async () => {
    const asked: Asked = [];
    const canned = lowerCanned();
    canned.inventory_valuation_preview = (input) => ok({ items: [PLACE({ standingWriteDown: String(input.asOf) < '2026-12-10' ? null : { unitValueMinor: 1200 } })], givenValues: [] });
    renderSurface(canned, asked, { valuationRun: { workspaceId: 'ws_test', asOf: '2026-11-30', lower: { itemId: 'it_1', itemName: 'Widget', text: '12.00', reason: '', since: '2026-12-10' } } });
    const calculated = async () => {
      const before = creates(asked).length;
      await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
      await userEvent.click(screen.getByTestId('calculate'));
      await waitFor(() => expect(creates(asked)).toHaveLength(before + 1));
      await screen.findByTestId('draft-review');
      return creates(asked).at(-1)?.input;
    };
    const lastRead = () => asked.filter((a) => a.action === 'inventory_valuation_preview').at(-1)?.input;
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12.00');
    expect(await calculated()).toMatchObject({ asOf: '2026-11-30', netRealisableValues: { it_1: 1200 } });
    for (const day of ['10.12.2026', '31.12.2026']) {
      await setDay(day);
      await waitFor(() => expect(lastRead()?.asOf).toBe(day.split('.').reverse().join('-')));
      expect(lastRead()).not.toHaveProperty('netRealisableValues');
      expect(await calculated()).not.toHaveProperty('netRealisableValues');
      expect(screen.getByRole('textbox', { name: fieldName })).toHaveValue('12.00');
    }
    await setDay('30.11.2026');
    expect(await calculated()).toMatchObject({ netRealisableValues: { it_1: 1200 } });
    const field = screen.getByRole('textbox', { name: fieldName });
    await userEvent.clear(field);
    await userEvent.type(field, '12{Tab}');
    await setDay('31.12.2026');
    expect(await calculated()).toMatchObject({ asOf: '2026-12-31', netRealisableValues: { it_1: 1200 } });
  });

  it('a silent value stays silent beside another item, and never comes back while its field is edited', async () => {
    const asked: Asked = [];
    const canned = lowerCanned();
    // 12.00 stands from 10.12. to 14.01.; the second item has no value.
    canned.inventory_valuation_preview = (input) => {
      const day = String(input.asOf);
      return ok({ items: [PLACE({ standingWriteDown: day >= '2026-12-10' && day < '2027-01-15' ? { unitValueMinor: 1200 } : null }), PLACE({ itemId: 'it_2', itemName: 'Gadget' })], givenValues: [] });
    };
    renderSurface(canned, asked, { valuationRun: { workspaceId: 'ws_test', asOf: '2026-11-30', lower: { itemId: 'it_1', itemName: 'Widget', text: '12.00', reason: '', since: '2026-12-10' } } });
    const field = () => screen.getByRole('textbox', { name: fieldName });
    const reads = () => asked.filter((a) => a.action === 'inventory_valuation_preview');
    await screen.findByRole('textbox', { name: fieldName });
    await setDay('31.01.2027');
    await waitFor(() => expect(field()).toHaveValue(''));
    await setDay('31.12.2026');
    await waitFor(() => expect(field()).toHaveValue('12.00'));
    await userEvent.type(screen.getByRole('textbox', { name: /Gadget/ }), '10{Tab}');
    await waitFor(() => expect(reads().at(-1)?.input.netRealisableValues).toEqual({ it_2: 1000 }));
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    expect(creates(asked).at(-1)?.input.netRealisableValues).toEqual({ it_2: 1000 });

    const before = reads().length;
    await userEvent.clear(field());
    await userEvent.tab();
    expect(await screen.findByText(new RegExp(de.invRun.lower.stands.replace('{item}', 'Widget')))).toBeInTheDocument();
    expect(reads().slice(before).some((a) => 'it_1' in ((a.input.netRealisableValues ?? {}) as object))).toBe(false);
  });

  it('a value that does not count says why in the run it was carried into: no amount, not below cost, above what stands, not in stock', async () => {
    const says = async (canned: Canned, text: string, words: string) => {
      const view = renderSurface(canned, undefined, started(text));
      expect(await screen.findByText(new RegExp(words))).toBeInTheDocument();
      view.unmount();
    };
    await says(lowerCanned(), '9.505', de.invRun.lower.wrong);
    await says(lowerCanned(), '99', valuation.invValuation.errors.value_not_below_cost);
    await says(lowerCanned(1200), '14', de.invRun.lower.stands.replace('{item}', 'Widget'));
    await says({ ...lowerCanned(), inventory_valuation_preview: ok({ items: [], givenValues: [] }) }, '12', `Widget: ${valuation.invValuation.errors.nothing_to_write_down}`);
  });

  it('waits for the goods of the day chosen before a typed value goes into a run, and a failed read can be tried again', async () => {
    const canned = lowerCanned();
    const plain = fakeTransport(canned);
    let go: () => void = () => {};
    let fail = false;
    renderSurface(canned, undefined, undefined, async (action, input, ...rest) => {
      if (action === 'inventory_valuation_preview' && input?.asOf === '2026-06-30') await new Promise<void>((done) => (go = done));
      if (action === 'inventory_valuation_preview' && fail) return { status: 0, body: { ok: false, error: 'transport_error' } };
      return plain(action, input, ...rest);
    });
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.type(await screen.findByRole('textbox', { name: fieldName }), '12{Tab}');
    await setDay('30.06.2026');
    expect(screen.getByTestId('calculate')).toBeDisabled();
    await act(async () => go());
    await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
    fail = true;
    await setDay('31.07.2026');
    const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
    expect(screen.getByTestId('calculate')).toBeDisabled();
    fail = false;
    await userEvent.click(again);
    expect(await screen.findByRole('textbox', { name: fieldName })).toHaveValue('12');
    await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
  });

  it('computes the live valuation report grouped by control account', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByRole('tab', { name: de.invRun.tab.report }));
    await userEvent.click(screen.getByTestId('run-report'));
    expect(await screen.findByTestId('report-result')).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'inventory_valuation_report')).toBe(true);
  });

  it('reconciles a period and shows the balanced status per account', async () => {
    renderSurface(baseCanned());
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByRole('tab', { name: de.invRun.tab.reconciliation }));
    await userEvent.click(screen.getByTestId('run-recon'));
    expect(await screen.findByTestId('recon-result')).toBeInTheDocument();
    // The per-account reconciliation row renders inside the shared DataTable, keyed by its account.
    expect(screen.getByText('acc_1200')).toBeInTheDocument();
    expect(screen.getByTestId('recon-status')).toHaveTextContent(de.invRun.reconStatus.balanced);
  });

  it('surfaces a reconciliation drift as an error state on the report', async () => {
    const canned = baseCanned();
    canned.inventory_reconciliation_report = ok({
      status: 'drift',
      accounts: [{ accountId: 'acc_1200', subLedgerRappen: 18000, glBalanceRappen: 23000, deltaRappen: -5000, status: 'drift' }],
      driftCount: 1,
      balancedCount: 0,
      unpostedCount: 0,
    });
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByRole('tab', { name: de.invRun.tab.reconciliation }));
    await userEvent.click(screen.getByTestId('run-recon'));
    expect(await screen.findByTestId('recon-status')).toHaveTextContent(de.invRun.reconStatus.drift);
  });

  it('hides the post/reverse affordance without the post capability', async () => {
    const canned = baseCanned();
    canned.whoami = whoamiWith(['read_master_data']);
    renderSurface(canned);
    await screen.findByTestId('runs-table');
    expect(screen.getByTestId('new-run')).toBeDisabled();
    // A posted run offers no reverse control to a reader who cannot post.
    expect(screen.queryByText(de.invRun.reverse)).not.toBeInTheDocument();
  });

  /** Each calculation answers a draft of its own, for the day it was asked for. */
  const counting = (canned: Canned) => {
    let n = 0;
    canned.inventory_valuation_create = (input) => ok({ run: RUN({ id: `run_c${(n += 1)}`, status: 'draft', asOf: input.asOf }), lines: [DRAFT_LINE] });
    return canned;
  };

  it('calculated again, the drawer names the draft it made before for the day, and never one of another day or an earlier drawer (D334)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(counting(baseCanned()), asked);
    const named = () => asked.filter((a) => a.action === 'inventory_valuation_create').map((a) => a.input.replacesRunId);
    const calculate = async () => {
      const before = named().length;
      await userEvent.click(screen.getByTestId('calculate'));
      await waitFor(() => expect(named()).toHaveLength(before + 1));
      await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
    };
    const setDay = async (day: string) => {
      const field = document.getElementById('valrun-asof') as HTMLInputElement;
      await userEvent.clear(field);
      await userEvent.type(field, `${day}{Tab}`);
      await waitFor(() => expect(screen.getByTestId('calculate')).toBeEnabled());
    };
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await setDay('31.12.2026');
    await calculate();
    await calculate();
    await setDay('30.11.2026');
    await calculate();
    await setDay('31.12.2026');
    await calculate();
    expect(named()).toEqual([undefined, 'run_c1', undefined, 'run_c2']);
    await userEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: de.invRun.close })[0] as HTMLElement);
    await userEvent.click(screen.getByTestId('new-run'));
    await calculate();
    expect(named().at(-1)).toBeUndefined();
  });

  it('closed, the drawer leaves its draft in the list, and one that calculated nothing reads nothing again', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    let made = false;
    const make = canned.inventory_valuation_create as RestResponse;
    canned.inventory_valuation_create = () => ((made = true), make);
    canned.inventory_valuation_list = () => ok({ items: made ? [RUN({ id: 'run_2', status: 'draft' })] : [], total: made ? 1 : 0 });
    renderSurface(canned, asked);
    const lists = () => asked.filter((a) => a.action === 'inventory_valuation_list').length;
    const close = () => userEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: de.invRun.close })[0] as HTMLElement);
    expect(await screen.findByText(de.invRun.empty.title)).toBeInTheDocument();
    const before = lists();
    await userEvent.click(screen.getByTestId('new-run'));
    await close();
    expect(lists()).toBe(before);
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    await screen.findByTestId('draft-review');
    await close();
    expect(await screen.findByTestId('runs-table')).toHaveTextContent(de.invRun.status.draft);
    expect(screen.queryByText(de.invRun.empty.title)).toBeNull();
    expect(lists()).toBe(before + 1);
  });

  it('a calculation answered after the drawer was closed brings its draft into the list', async () => {
    const canned = baseCanned();
    let made = false;
    canned.inventory_valuation_list = () => ok({ items: made ? [RUN({ id: 'run_2', status: 'draft' })] : [], total: made ? 1 : 0 });
    const answer: { give: () => void } = { give: () => undefined };
    const plain = fakeTransport(canned);
    renderSurface(canned, undefined, undefined, (action, input) => (action === 'inventory_valuation_create' ? new Promise<RestResponse>((r) => { answer.give = () => { made = true; r(baseCanned().inventory_valuation_create as RestResponse); }; }) : plain(action, input)));
    await screen.findByText(de.invRun.empty.title);
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    await userEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: de.invRun.close })[0] as HTMLElement);
    expect(await screen.findByText(de.invRun.empty.title)).toBeInTheDocument();
    act(() => answer.give());
    expect(await screen.findByTestId('runs-table')).toHaveTextContent(de.invRun.status.draft);
  });

  it.each(['inventory_valuation_get', 'inventory_valuation_post'])('a draft somebody dropped meanwhile says so in words and is put away (%s)', async (at) => {
    const canned = baseCanned();
    canned.inventory_valuation_get = ok({ run: RUN({ id: 'run_2', status: at === 'inventory_valuation_get' ? 'discarded' : 'draft', stale: false }), lines: [DRAFT_LINE] });
    canned.inventory_valuation_post = { status: 409, body: { ok: false, error: 'run_discarded', runId: 'run_2' } };
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(canned, asked);
    await screen.findByTestId('runs-table');
    await userEvent.click(screen.getByTestId('new-run'));
    await userEvent.click(screen.getByTestId('calculate'));
    await userEvent.click(await screen.findByTestId('post-run'));
    if (at === 'inventory_valuation_post') await userEvent.click(await screen.findByTestId('confirm-post-run'));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(lager.stock.error.run_discarded);
    expect(alert).not.toHaveTextContent('run_discarded');
    expect(screen.queryByTestId('draft-review')).toBeNull();
    expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(at === 'inventory_valuation_post');
  });

  it('a draft is dropped from its row, with the right that made it, and stays listed as discarded (D334)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    let status = 'draft';
    canned.whoami = whoamiWith(['read_master_data', 'inventory.setup']);
    canned.inventory_valuation_list = () => ok({ items: [RUN({ id: 'run_2', status })], total: 1 });
    canned.inventory_valuation_discard = () => {
      status = 'discarded';
      return ok({ run: RUN({ id: 'run_2', status }) });
    };
    renderSurface(canned, asked);
    const table = await screen.findByTestId('runs-table');
    await userEvent.click(await within(table).findByRole('button', { name: /^Aktionen|^Weitere/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.invRun.discard }));
    await waitFor(() => expect(within(screen.getByTestId('runs-table')).getByText(de.invRun.status.discarded)).toBeInTheDocument());
    expect(asked.find((a) => a.action === 'inventory_valuation_discard')?.input).toMatchObject({ runId: 'run_2', idempotencyKey: expect.any(String) });
  });
});

describe('ValuationRuns, the list of runs', () => {
  it('asks for the most runs the verb answers, says when there may be more, and sorts a figure as a figure', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_valuation_list = ok({ items: Array.from({ length: 500 }, (_, i) => RUN({ id: `r${i}`, totalValueRappen: (i * 7919) % 100003 })) });
    renderSurface(canned, asked);
    expect(await screen.findByText(/500/, { selector: '.data-table-note, .data-table-note *' })).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'inventory_valuation_list')?.input.limit).toBe(500);
  });
});
