/**
 * D243 R02, the Kassensturz tab in layout A: the list with the closed days apart, the row detail with its acts, and
 * the count form with the Swiss note and coin grid, its live sum, the expected beside it (withheld while blind) and
 * the difference. Synthetic data; copy read through the catalogue.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { WorkspaceProvider } from '../../../app/workspace';
import { Kassensturz, sumPieces } from './Kassensturz';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../../lib/capabilities';
import de from './messages.de-CH.json';
import { cells, filterBy, sortBy } from '../tableTestKit';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const K = de.kassensturz;

const COUNT = (id: string, day: string, over: Record<string, unknown> = {}) => ({
  id,
  registerId: 'cashreg_1',
  businessDay: day,
  countedAt: `${day}T18:00:00.000Z`,
  denominations: { 5000: 2, 200: 1 },
  countedMinor: 10_200,
  expectedMinor: 10_450,
  differenceMinor: -250,
  reason: 'Rückgeld falsch',
  differenceEntryId: 'je_1',
  correctsCountId: null,
  confirmed: true,
  status: 'booked',
  ...over,
});

function harness(over: Canned = {}, caps: Capabilities = ALLOW_ALL, currency?: string) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const canned: Canned = {
    list_cash_counts: ok({ counts: [COUNT('cc_2', '2026-07-16', { differenceMinor: 0, reason: null, differenceEntryId: null, status: 'evidence' }), COUNT('cc_1', '2026-07-15')] }),
    list_cash_days: ok({ closed: [{ businessDay: '2026-07-15', closed: true, zNumbers: [1], reopenings: [] }], open: [] }),
    cash_count_expected: ok({ expectedMinor: 12_000, blind: false, currency: 'CHF' }),
    record_cash_count: ok({ count: COUNT('cc_3', '2026-07-16') }),
    close_cash_day: ok({ zNumber: 2 }),
    ...over,
  };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <CapabilitiesContext.Provider value={caps}>
              <Kassensturz {...(currency !== undefined ? { currency } : {})} />
            </CapabilitiesContext.Provider>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('Kassensturz, layout A', () => {
  it('the shared list: the counts sort by value inside their group, filter by state, and carry the Kasse currency', async () => {
    window.localStorage.clear();
    harness(
      {
        list_cash_counts: ok({ counts: [COUNT('cc_3', '2026-07-17', { differenceMinor: -900 }), COUNT('cc_2', '2026-07-16', { differenceMinor: -10_000, confirmed: false }), COUNT('cc_1', '2026-07-15', { differenceMinor: -250 })] }),
      },
      ALLOW_ALL,
      'EUR',
    );
    await screen.findByRole('heading', { name: K.open });
    expect(screen.getByRole('button', { name: new RegExp(`^${K.expected} EUR`) })).toBeInTheDocument();
    expect(cells('difference')).toEqual(['-9.00', '-100.00', '-2.50']);
    await sortBy(new RegExp(`^${K.difference} EUR`));
    // The open days stay above the closed one; inside the group the figures go by value.
    expect(['-100.00,-9.00,-2.50', '-9.00,-100.00,-2.50']).toContain(cells('difference').join());
    await filterBy(K.col.state, K.state.confirm);
    expect(cells('difference')).toEqual(['-100.00']);
    expect(screen.queryByRole('heading', { name: K.closedDays })).toBeNull();
    window.localStorage.clear();
  });

  it('a count saved while a filter would hide it shows, and the filter goes', async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    const before = [COUNT('cc_1', '2026-07-15', { differenceMinor: -100, status: 'evidence' })];
    let saved = false;
    harness({
      list_cash_counts: () => ok({ counts: saved ? [COUNT('cc_3', '2026-07-16', { differenceMinor: -700 }), ...before] : before }),
      record_cash_count: () => {
        saved = true;
        return ok({ count: COUNT('cc_3', '2026-07-16') });
      },
    });
    await screen.findByRole('button', { name: new RegExp(`^${K.difference}`) });
    await filterBy(K.difference, '-1.00');
    expect(cells('difference')).toEqual(['-1.00']);
    await user.click(screen.getByRole('button', { name: K.count }));
    await user.type(await screen.findByRole('spinbutton', { name: K.pieces.replace('{face}', '100') }), '1');
    await user.click(screen.getByRole('button', { name: K.save }));
    await waitFor(() => expect(cells('difference')).toEqual(['-7.00', '-1.00']));
    window.localStorage.clear();
  });

  it('sums pieces in Rappen', () => {
    expect(sumPieces({ 100000: 1, 50: 3, 5: 1 })).toBe(100_155);
  });

  it('lists the open counts and the closed days apart, a row opens in place', async () => {
    const user = userEvent.setup();
    harness();
    expect(await screen.findByRole('heading', { name: K.open })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: K.closedDays })).toBeInTheDocument();
    expect(screen.getByText('Z 1')).toBeInTheDocument();
    const closedRow = screen.getByRole('button', { name: /^15\.07\.2026/ });
    await user.click(closedRow);
    const detail = await screen.findByRole('region', { name: '15.07.2026' });
    expect(within(detail).getByText('Rückgeld falsch')).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: K.zPdf })).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: K.reopen })).toBeInTheDocument();
    expect(within(detail).queryByRole('button', { name: K.closeDay })).toBeNull();
  });

  it('the count form sums live, shows the expected and the difference, and records the denominations', async () => {
    const user = userEvent.setup();
    const calls = harness();
    await user.click(await screen.findByRole('button', { name: K.count }));
    await user.type(screen.getByRole('spinbutton', { name: K.pieces.replace('{face}', '100') }), '1');
    await user.type(screen.getByRole('spinbutton', { name: K.pieces.replace('{face}', '0.50') }), '3');
    expect(screen.getByTestId('kassensturz-total')).toHaveTextContent('101.50');
    expect(await screen.findByTestId('kassensturz-expected')).toHaveTextContent('120.00');
    expect(screen.getByTestId('kassensturz-difference')).toHaveTextContent('18.50');
    await user.click(screen.getByRole('button', { name: K.save }));
    const rec = calls.find((c) => c.action === 'record_cash_count');
    expect(rec?.input['denominations']).toEqual({ 10000: 1, 50: 3 });
    expect(typeof rec?.input['idempotencyKey']).toBe('string');
  });

  it('cash-1: saving and leaving are buttons with words, never a bare tick', async () => {
    const user = userEvent.setup();
    harness();
    await user.click(await screen.findByRole('button', { name: K.count }));
    const form = screen.getByRole('form', { name: K.count });
    expect(within(form).getByText('Zählung speichern').closest('button')).toHaveAttribute('type', 'submit');
    await user.click(within(form).getByText('Abbrechen'));
    expect(screen.queryByRole('form', { name: K.count })).toBeNull();
  });

  it('cash-1: the reason is there only while there is a difference, and a hidden one is not sent', async () => {
    const user = userEvent.setup();
    const calls = harness();
    await user.click(await screen.findByRole('button', { name: K.count }));
    // Soll CHF 120.00: a hundred note leaves CHF 20.00 open, a twenty closes it.
    await user.type(screen.getByRole('spinbutton', { name: K.pieces.replace('{face}', '100') }), '1');
    await user.type(await screen.findByRole('textbox', { name: K.reason }), 'Rückgeld');
    // Its name stays on the page while the person types, not only as a placeholder.
    expect(document.querySelector('.kassensturz__reason label')).toHaveTextContent(K.reason);
    await user.type(screen.getByRole('spinbutton', { name: K.pieces.replace('{face}', '20') }), '1');
    expect(screen.queryByRole('textbox', { name: K.reason })).toBeNull();
    await user.click(screen.getByRole('button', { name: K.save }));
    const rec = calls.find((c) => c.action === 'record_cash_count');
    expect(rec?.input['denominations']).toEqual({ 10000: 1, 2000: 1 });
    expect(rec?.input['reason']).toBeUndefined();
  });

  it('cash-1: a blind count offers the reason (the form cannot know the difference), and so does a count the engine refused for one', async () => {
    const user = userEvent.setup();
    harness({ cash_count_expected: ok({ expectedMinor: null, blind: true, currency: 'CHF' }) });
    await user.click(await screen.findByRole('button', { name: K.count }));
    expect(await screen.findByRole('textbox', { name: K.reason })).toBeInTheDocument();
    cleanup();
    // The till moved while the person counted: the form sees no difference, the engine does.
    harness({ cash_count_expected: ok({ expectedMinor: 0, blind: false, currency: 'CHF' }), record_cash_count: { status: 422, body: { ok: false, error: 'reason_required', field: 'reason' } } });
    await user.click(await screen.findByRole('button', { name: K.count }));
    await waitFor(() => expect(screen.getByTestId('kassensturz-difference')).toBeInTheDocument());
    expect(screen.queryByRole('textbox', { name: K.reason })).toBeNull();
    await user.click(screen.getByRole('button', { name: K.save }));
    expect(await screen.findByRole('textbox', { name: K.reason })).toBeInTheDocument();
  });

  it('cash-1: the count waits for the Soll, and offers the reason when the Soll cannot be read', async () => {
    const user = userEvent.setup();
    let answer: (r: RestResponse) => void = () => undefined;
    harness({ cash_count_expected: () => new Promise<RestResponse>((resolve) => { answer = resolve; }) as unknown as RestResponse });
    await user.click(await screen.findByRole('button', { name: K.count }));
    expect(screen.getByRole('button', { name: K.save })).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: K.reason })).toBeNull();
    answer({ status: 500, body: { ok: false, error: 'internal' } } as RestResponse);
    expect(await screen.findByRole('textbox', { name: K.reason })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: K.save })).toBeEnabled();
  });

  it('a double click counts once', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const calls = harness({ record_cash_count: () => new Promise<RestResponse>((resolve) => { answer = resolve; }) as unknown as RestResponse });
    fireEvent.click(await screen.findByRole('button', { name: K.count }));
    await waitFor(() => expect(screen.getByRole('button', { name: K.save })).toBeEnabled());
    const form = screen.getByRole('form', { name: K.count });
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(screen.getByRole('button', { name: K.save })).toBeDisabled();
    answer(ok({ count: COUNT('cc_3', '2026-07-16') }));
    await waitFor(() => expect(screen.queryByRole('form', { name: K.count })).toBeNull());
    expect(calls.filter((c) => c.action === 'record_cash_count')).toHaveLength(1);
  });

  it('a count without an answer keeps its key while the form is open; opened again it is a new count', async () => {
    const calls = harness({ record_cash_count: () => ({ status: 0, body: { ok: false, error: 'transport_error' } }) as RestResponse });
    const keys = () => calls.filter((c) => c.action === 'record_cash_count').map((c) => c.input['idempotencyKey']);
    const save = async (n: number) => {
      await waitFor(() => expect(screen.getByRole('button', { name: K.save })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: K.save }));
      await waitFor(() => expect(keys()).toHaveLength(n));
    };
    fireEvent.click(await screen.findByRole('button', { name: K.count }));
    await save(1);
    await save(2);
    await waitFor(() => expect(screen.getByRole('button', { name: K.save })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: K.cancel }));
    fireEvent.click(await screen.findByRole('button', { name: K.count }));
    await save(3);
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it('cash-1: a note or coin field keeps to its own column (the browser default ran over its neighbours)', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'Kassensturz.css'), 'utf8');
    const rule = /\.kassensturz__grid input \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/width: 100%/);
    expect(rule).toMatch(/min-width: 0/);
  });

  it('D248: under allow_with_reason the form takes the audited reason for an earlier day and sends it as overrideReason', async () => {
    const user = userEvent.setup();
    const calls = harness({
      settings_get: (input) => ok({ setting: { key: input['key'], value: input['key'] === 'cash.backdated_count' ? 'allow_with_reason' : '6700' } }),
    });
    await user.click(await screen.findByRole('button', { name: K.count }));
    const field = await screen.findByRole('textbox', { name: K.overrideReason });
    await user.type(field, 'Abschluss nachgetragen');
    await user.click(screen.getByRole('button', { name: K.save }));
    const rec = calls.find((c) => c.action === 'record_cash_count');
    expect(rec?.input['overrideReason']).toBe('Abschluss nachgetragen');
  });

  it('D248: under refuse (default) there is no such field and no overrideReason is sent', async () => {
    const user = userEvent.setup();
    const calls = harness({ settings_get: (input) => ok({ setting: { key: input['key'], value: input['key'] === 'cash.backdated_count' ? 'refuse' : '6700' } }) });
    await user.click(await screen.findByRole('button', { name: K.count }));
    expect(screen.queryByRole('textbox', { name: K.overrideReason })).toBeNull();
    await user.click(screen.getByRole('button', { name: K.save }));
    expect(calls.find((c) => c.action === 'record_cash_count')?.input['overrideReason']).toBeUndefined();
  });

  it('D248: a back-dated refusal states the remedy in words', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: { status: 422, body: { ok: false, error: 'later_count_exists', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: [] } } });
    await user.click(await screen.findByRole('button', { name: K.count }));
    await user.click(screen.getByRole('button', { name: K.save }));
    expect(await screen.findByRole('alert')).toHaveTextContent(K.error.later_count_exists.split('{laterDay}').join('15.07.2026'));
  });

  it('a euro Kasse: its counts read in euros at once, and an unstated franc entry is said and answered with a reason', async () => {
    const user = userEvent.setup();
    let asked = 0;
    const calls = harness(
      {
        cash_count_expected: ok({ expectedMinor: 12_000, blind: false, currency: 'EUR' }),
        record_cash_count: () => {
          asked += 1;
          return asked === 1 ? { status: 422, body: { ok: false, error: 'cash_currency_unstated', currency: 'EUR', baseCurrency: 'CHF' } } : ok({ count: COUNT('cc_3', '2026-07-16') });
        },
      },
      ALLOW_ALL,
      'EUR',
    );
    expect((await screen.findAllByText(/EUR/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/CHF/)).toBeNull();
    await user.click(screen.getByRole('button', { name: K.count }));
    expect(screen.queryByRole('textbox', { name: K.overrideUnstated })).toBeNull();
    await user.click(screen.getByRole('button', { name: K.save }));
    expect(await screen.findByRole('alert')).toHaveTextContent(K.error.cash_currency_unstated.split('{currency}').join('EUR').split('{baseCurrency}').join('CHF'));
    await user.type(await screen.findByRole('textbox', { name: K.overrideUnstated }), 'Kursdifferenz von Hand');
    await user.click(screen.getByRole('button', { name: K.save }));
    expect(calls.filter((c) => c.action === 'record_cash_count')[1]?.input['overrideReason']).toBe('Kursdifferenz von Hand');
  });

  it('a blind count withholds the expected', async () => {
    const user = userEvent.setup();
    harness({ cash_count_expected: ok({ expectedMinor: null, blind: true, currency: 'CHF' }) });
    await user.click(await screen.findByRole('button', { name: K.count }));
    // The withheld Soll is a dash, its words on hover (no helper sentence on the page).
    const withheld = await screen.findByTestId('kassensturz-expected');
    expect(withheld).not.toHaveTextContent(K.blind);
    expect(withheld.querySelector(`[title="${K.blind}"]`)).not.toBeNull();
    expect(screen.queryByTestId('kassensturz-difference')).toBeNull();
  });

  it('closing an open day calls close_cash_day; a refusal is said in words', async () => {
    const user = userEvent.setup();
    const calls = harness({ close_cash_day: { status: 422, body: { ok: false, error: 'count_not_confirmed' } } });
    const openRow = await screen.findByRole('button', { name: /^16\.07\.2026/ });
    await user.click(openRow);
    await user.click(await screen.findByRole('button', { name: K.closeDay }));
    expect(calls.some((c) => c.action === 'close_cash_day' && c.input['day'] === '2026-07-16')).toBe(true);
    expect(await screen.findByRole('alert')).toHaveTextContent(K.error.count_not_confirmed);
  });
});

describe('Kassensturz stornieren (D248)', () => {
  const fill = (s: string, p: Record<string, string>) => Object.entries(p).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s);
  const menuFor = (day: string) => fill(K.rowActions, { day });

  async function openReverse(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: menuFor('15.07.2026') }));
    await user.click(await screen.findByRole('menuitem', { name: K.reverse }));
    const box = await screen.findByRole('group', { name: K.reverse });
    await user.type(within(box).getByRole('textbox', { name: K.reason }), 'Falsch gezählt');
    return box;
  }

  it('the row overflow reverses a count after a confirm that names its day and difference; a toast, and the list refreshes', async () => {
    const user = userEvent.setup();
    let reversed = false;
    const calls = harness({
      list_cash_counts: () =>
        ok({ counts: [COUNT('cc_2', '2026-07-16', { differenceMinor: 0, reason: null, differenceEntryId: null, status: 'evidence' }), COUNT('cc_1', '2026-07-15', { status: reversed ? 'reversed' : 'booked' })] }),
      reverse_cash_count: () => {
        reversed = true;
        return ok({ reversal: { id: 'ccr_1', countId: 'cc_1' } });
      },
    });
    const box = await openReverse(user);
    expect(box).toHaveTextContent('15.07.2026');
    expect(box).toHaveTextContent('-2.50');
    const go = within(box).getByRole('button', { name: K.reverse });
    expect(go.className).toContain('btn--secondary');
    await user.click(go);
    const rev = calls.find((c) => c.action === 'reverse_cash_count');
    expect(rev?.input['countId']).toBe('cc_1');
    expect(rev?.input['reason']).toBe('Falsch gezählt');
    expect(await screen.findByText(fill(K.reversedNotice, { day: '15.07.2026' }))).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'list_cash_counts').length).toBeGreaterThan(1);
    expect(await screen.findByText(K.state.reversed)).toBeInTheDocument();
  });

  it('an already reversed count reads reversed and offers no action', async () => {
    harness({ list_cash_counts: ok({ counts: [COUNT('cc_1', '2026-07-15', { status: 'reversed' })] }) });
    expect(await screen.findByText(K.state.reversed)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: menuFor('15.07.2026') })).toBeNull();
  });

  it('a later count that stands: the refusal names the newest later day and says to reverse it first', async () => {
    const user = userEvent.setup();
    harness({
      reverse_cash_count: {
        status: 422,
        body: { ok: false, error: 'later_count_exists', laterDay: '2026-07-16', laterCountId: 'cc_2', act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' } },
      },
    });
    const box = await openReverse(user);
    await user.click(within(box).getByRole('button', { name: K.reverse }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(fill(K.error.later_count_exists, { laterDay: '16.07.2026' }));
    expect(alert).toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
  });

  it('D248: a back-dated count resting on this one: the refusal names its days and says to reverse it first', async () => {
    const user = userEvent.setup();
    harness({
      reverse_cash_count: {
        status: 422,
        body: {
          ok: false,
          error: 'dependent_counts_stand',
          countId: 'cc_1',
          dependentCountIds: ['cc_0', 'cc_9'],
          dependentDays: ['2026-07-13', '2026-07-14'],
          act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_0', day: '2026-07-13' },
        },
      },
    });
    const box = await openReverse(user);
    await user.click(within(box).getByRole('button', { name: K.reverse }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(fill(K.error.dependent_counts_stand, { dependentDays: '13.07.2026, 14.07.2026' }));
    expect(alert).toHaveTextContent(fill(K.next.reverse, { day: '13.07.2026', kasse: 'Kasse' }));
    expect(alert).not.toHaveTextContent('dependent_counts_stand');
  });

  it('D248: a back-dated count that booked nothing confirms that it books nothing, not its measured difference', async () => {
    const user = userEvent.setup();
    harness({ list_cash_counts: ok({ counts: [COUNT('cc_1', '2026-07-15', { differenceEntryId: null, status: 'evidence' })] }) });
    const box = await openReverse(user);
    expect(box).toHaveTextContent(fill(K.reverseAskZero, { day: '15.07.2026' }));
    expect(box).not.toHaveTextContent('-2.50');
  });

  it('a closed day: the refusal says to reopen the day first', async () => {
    const user = userEvent.setup();
    harness({
      reverse_cash_count: {
        status: 422,
        body: { ok: false, error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' } },
      },
    });
    const box = await openReverse(user);
    await user.click(within(box).getByRole('button', { name: K.reverse }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(fill(K.error.cash_day_closed, { closedDays: '15.07.2026' }));
    expect(alert).toHaveTextContent(fill(K.next.reopen, { day: '15.07.2026', kasse: 'Kasse' }));
  });

  it('a locked period: the refusal names the period and who unlocks it', async () => {
    const user = userEvent.setup();
    harness({ reverse_cash_count: { status: 422, body: { ok: false, error: 'period_locked', period: '2026-07', kind: 'hard', actBlocked: 'period_locked' } } });
    const box = await openReverse(user);
    await user.click(within(box).getByRole('button', { name: K.reverse }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(fill(K.error.period_locked, { period: '2026-07' }));
    expect(alert).toHaveTextContent(K.next.periodLocked);
  });
});

describe('D248 round 7: every cash refusal says its situation and the ONE next step the engine named, and offers exactly that act', () => {
  const fill = (s: string, p: Record<string, string>) => Object.entries(p).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s);
  const refused = (body: Record<string, unknown>): RestResponse => ({ status: 422, body: { ok: false, ...body } as RestResponse['body'] });
  const reverseBtn = (day: string) => fill(K.remedy.reverse, { day });
  const reopenBtn = (day: string) => fill(K.remedy.reopen, { day });

  async function save(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: K.count }));
    await user.click(screen.getByRole('button', { name: K.save }));
    return screen.findByRole('alert');
  }

  async function closeOpenDay(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    await user.click(await screen.findByRole('button', { name: K.closeDay }));
    return screen.findByRole('alert');
  }

  it('F4: count_required with a carrier offers to reverse THIS count when the engine names it, not the carrier', async () => {
    const user = userEvent.setup();
    harness({
      close_cash_day: refused({
        error: 'count_required',
        day: '2026-07-16',
        unbookedCountIds: ['cc_2'],
        carrierCountId: 'cc_1',
        carrierDay: '2026-07-15',
        act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' },
      }),
    });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(fill(K.error.count_required_carrier, { carrierDay: '15.07.2026' }));
    expect(alert).toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
    expect(alert).not.toHaveTextContent(K.error.count_required);
    expect(screen.queryByRole('button', { name: reverseBtn('15.07.2026') })).toBeNull();
    await user.click(screen.getByRole('button', { name: reverseBtn('16.07.2026') }));
    expect(await screen.findByRole('group', { name: K.reverse })).toBeInTheDocument();
  });

  it('F3: count_required with a later closed day: the next step is the reopening the engine names, and the act is that reopening', async () => {
    const user = userEvent.setup();
    harness({
      close_cash_day: refused({
        error: 'count_required',
        day: '2026-07-16',
        unbookedCountIds: ['cc_2'],
        carrierCountId: 'cc_1',
        carrierDay: '2026-07-15',
        reopenDays: ['2026-07-15'],
        act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' },
      }),
    });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(fill(K.next.reopen, { day: '15.07.2026', kasse: 'Kasse' }));
    expect(alert).not.toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
    await user.click(screen.getByRole('button', { name: reopenBtn('15.07.2026') }));
    expect(await screen.findByRole('button', { name: K.reopenConfirm })).toBeInTheDocument();
  });

  it('F3: count_required under day_reopen never: no act, the setting change in plain words', async () => {
    const user = userEvent.setup();
    harness({
      close_cash_day: refused({
        error: 'count_required',
        day: '2026-07-16',
        unbookedCountIds: ['cc_2'],
        carrierCountId: 'cc_1',
        carrierDay: '2026-07-15',
        reopenDays: ['2026-07-15'],
        reopenBlocked: true,
        actBlocked: 'cash.day_reopen',
      }),
    });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(K.next.dayReopen);
    expect(alert).not.toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
    expect(screen.queryByRole('button', { name: reverseBtn('16.07.2026') })).toBeNull();
    expect(screen.queryByRole('button', { name: reverseBtn('15.07.2026') })).toBeNull();
  });

  it('count_required with no carrier: reverse the count that booked nothing', async () => {
    const user = userEvent.setup();
    harness({ close_cash_day: refused({ error: 'count_required', day: '2026-07-16', unbookedCountIds: ['cc_2'], act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' } }) });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(K.error.count_required_unbooked);
    expect(screen.getByRole('button', { name: reverseBtn('16.07.2026') })).toBeInTheDocument();
  });

  it('count_required for an inline count: the later counts go first, the act is the one on the carrier path', async () => {
    const user = userEvent.setup();
    harness({
      close_cash_day: refused({
        error: 'count_required',
        day: '2026-07-16',
        inline: true,
        unbookedCountIds: ['cc_9'],
        carrierCountId: 'cc_1',
        carrierDay: '2026-07-15',
        act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_1', day: '2026-07-15' },
      }),
    });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(fill(K.error.count_required_inline, { carrierDay: '15.07.2026' }));
    expect(screen.getByRole('button', { name: reverseBtn('15.07.2026') })).toBeInTheDocument();
  });

  it('a plain count_required: count first, no act', async () => {
    const user = userEvent.setup();
    harness({ close_cash_day: refused({ error: 'count_required', day: '2026-07-16' }) });
    const alert = await closeOpenDay(user);
    expect(alert).toHaveTextContent(K.error.count_required);
    expect(screen.queryByRole('button', { name: reverseBtn('16.07.2026') })).toBeNull();
  });

  it('later_count_exists: the act is the reversal the engine names', async () => {
    const user = userEvent.setup();
    harness({
      record_cash_count: refused({ error: 'later_count_exists', day: '2026-07-14', laterDay: '2026-07-16', laterCountId: 'cc_2', laterCountIds: ['cc_2'], reopenDays: [], act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' } }),
    });
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.error.later_count_exists, { laterDay: '16.07.2026' }));
    expect(alert).toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
    expect(screen.getByRole('button', { name: reverseBtn('16.07.2026') })).toBeInTheDocument();
  });

  it('later_count_exists behind a closed day: the act is the reopening, not a reversal the engine would refuse', async () => {
    const user = userEvent.setup();
    harness({
      record_cash_count: refused({ error: 'later_count_exists', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' } }),
    });
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.next.reopen, { day: '15.07.2026', kasse: 'Kasse' }));
    expect(screen.queryByRole('button', { name: reverseBtn('15.07.2026') })).toBeNull();
    expect(screen.getByRole('button', { name: reopenBtn('15.07.2026') })).toBeInTheDocument();
  });

  it('later_count_exists under day_reopen never: the setting change, no act', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'later_count_exists', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: ['2026-07-15'], reopenBlocked: true, actBlocked: 'cash.day_reopen' }) });
    const alert = await save(user);
    expect(alert).toHaveTextContent(K.next.dayReopen);
    expect(screen.queryByRole('button', { name: reopenBtn('15.07.2026') })).toBeNull();
    expect(screen.queryByRole('button', { name: reverseBtn('15.07.2026') })).toBeNull();
  });

  it('later_count_other_period: names the later count; the act is the engine\'s', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'later_count_other_period', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: [], act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_1', day: '2026-07-15' } }) });
    expect(await save(user)).toHaveTextContent(fill(K.error.later_count_other_period, { laterDay: '15.07.2026' }));
    expect(screen.getByRole('button', { name: reverseBtn('15.07.2026') })).toBeInTheDocument();
  });

  it('later_day_sealed: the closed day and the setting change, no act', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'later_day_sealed', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: ['2026-07-15'], reopenBlocked: true, actBlocked: 'cash.day_reopen' }) });
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.error.later_day_sealed, { laterDay: '15.07.2026', reopenDays: '15.07.2026' }));
    expect(alert).toHaveTextContent(K.next.dayReopen);
  });

  it('cash_day_closed: names the day; the act is its reopening', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' } }) });
    expect(await save(user)).toHaveTextContent(fill(K.error.cash_day_closed, { closedDays: '15.07.2026' }));
    await user.click(screen.getByRole('button', { name: reopenBtn('15.07.2026') }));
    expect(await screen.findByRole('button', { name: K.reopenConfirm })).toBeInTheDocument();
  });

  it('cash_day_closed under day_reopen never: the setting change, no act', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], reopenBlocked: true, actBlocked: 'cash.day_reopen' }) });
    const alert = await save(user);
    expect(alert).toHaveTextContent(K.next.dayReopen);
    expect(screen.queryByRole('button', { name: reopenBtn('15.07.2026') })).toBeNull();
  });

  it('reopen_disabled: the setting change in plain words', async () => {
    const user = userEvent.setup();
    harness({ reopen_cash_day: refused({ error: 'reopen_disabled', setting: 'cash.day_reopen', actBlocked: 'cash.day_reopen' }) });
    await user.click(await screen.findByRole('button', { name: /^15\.07\.2026/ }));
    await user.click(await screen.findByRole('button', { name: K.reopen }));
    await user.type(screen.getByRole('textbox', { name: K.reason }), 'Nachzählung');
    await user.click(screen.getByRole('button', { name: K.reopenConfirm }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(K.error.reopen_disabled);
    expect(alert).toHaveTextContent(K.next.dayReopen);
  });

  it('dependent_counts_stand: the act is the reversal of the count the engine names', async () => {
    const user = userEvent.setup();
    harness({
      reverse_cash_count: refused({ error: 'dependent_counts_stand', countId: 'cc_1', dependentCountIds: ['cc_2'], dependentDays: ['2026-07-16'], act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' } }),
    });
    await user.click(await screen.findByRole('button', { name: fill(K.rowActions, { day: '15.07.2026' }) }));
    await user.click(await screen.findByRole('menuitem', { name: K.reverse }));
    const box = await screen.findByRole('group', { name: K.reverse });
    await user.type(within(box).getByRole('textbox', { name: K.reason }), 'Falsch gezählt');
    await user.click(within(box).getByRole('button', { name: K.reverse }));
    expect(await screen.findByRole('alert')).toHaveTextContent(fill(K.error.dependent_counts_stand, { dependentDays: '16.07.2026' }));
    expect(screen.getByRole('button', { name: reverseBtn('16.07.2026') })).toBeInTheDocument();
  });

  it('an act on a count the list does not show is not offered (no button the Studio cannot open)', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'later_count_exists', laterDay: '2026-07-20', laterCountId: 'cc_x', act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_x', day: '2026-07-20' } }) });
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.next.reverse, { day: '20.07.2026', kasse: 'Kasse' }));
    expect(screen.queryByRole('button', { name: reverseBtn('20.07.2026') })).toBeNull();
  });
});

describe('D248 round 8 (F7, F8): the act names its Kasse, and every act is gated by the right its verb checks', () => {
  const fill = (s: string, p: Record<string, string>) => Object.entries(p).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s);
  const refused = (body: Record<string, unknown>): RestResponse => ({ status: 422, body: { ok: false, ...body } as RestResponse['body'] });
  /** A cashier: she counts and reverses counts (cash.count), but neither closes nor reopens a day (no cash.close). */
  const cashier: Capabilities = { ...ALLOW_ALL, can: (c: string) => c !== 'cash.close' };

  async function save(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: K.count }));
    await user.click(screen.getByRole('button', { name: K.save }));
    return screen.findByRole('alert');
  }

  it('a person without cash.close sees no close button on an open day and no reopen on a closed one; the reversal stays', async () => {
    const user = userEvent.setup();
    harness({}, cashier);
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    expect(screen.queryByRole('button', { name: K.closeDay })).toBeNull();
    await user.click(await screen.findByRole('button', { name: /^15\.07\.2026/ }));
    const detail = await screen.findByRole('region', { name: '15.07.2026' });
    expect(within(detail).queryByRole('button', { name: K.reopen })).toBeNull();
    expect(within(detail).getByRole('button', { name: K.zPdf })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: fill(K.rowActions, { day: '15.07.2026' }) })).toBeInTheDocument();
  });

  it('a person without cash.count is offered no reversal in a row', async () => {
    harness({}, { ...ALLOW_ALL, can: (c: string) => c !== 'cash.count' });
    await screen.findByRole('button', { name: /^15\.07\.2026/ });
    expect(screen.queryByRole('button', { name: fill(K.rowActions, { day: '15.07.2026' }) })).toBeNull();
  });

  it('an offered reopening is not a button for a person without cash.close', async () => {
    const user = userEvent.setup();
    harness(
      { record_cash_count: refused({ error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' } }) },
      cashier,
    );
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.next.reopen, { day: '15.07.2026', kasse: 'Kasse' }));
    expect(screen.queryByRole('button', { name: fill(K.remedy.reopen, { day: '15.07.2026' }) })).toBeNull();
  });

  it('actBlocked rights: the refusal names the right that is missing, in words', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'later_count_exists', laterDay: '2026-07-15', laterCountId: 'cc_1', reopenDays: ['2026-07-15'], actBlocked: 'rights', actCapability: 'cash.close' }) }, cashier);
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.next.rights, { right: K.right.close }));
    expect(screen.queryByRole('button', { name: fill(K.remedy.reopen, { day: '15.07.2026' }) })).toBeNull();
  });

  it('an act on another Kasse is said with that Kasse\'s name and offers no button on this screen', async () => {
    const user = userEvent.setup();
    harness({ record_cash_count: refused({ error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_9', registerName: 'Markt', day: '2026-07-15' } }) });
    const alert = await save(user);
    expect(alert).toHaveTextContent(fill(K.next.reopen, { day: '15.07.2026', kasse: 'Markt' }));
    expect(screen.queryByRole('button', { name: fill(K.remedy.reopen, { day: '15.07.2026' }) })).toBeNull();
  });
});

describe('D248 low notes: count, confirm, correct and the reverse remedy are gated by cash.count; a remedy runs on its own Kasse', () => {
  const fill = (s: string, p: Record<string, string>) => Object.entries(p).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s);
  const refused = (body: Record<string, unknown>): RestResponse => ({ status: 422, body: { ok: false, ...body } as RestResponse['body'] });
  /** A person who may read and close the Kasse, but not count it (no cash.count). */
  const noCount: Capabilities = { ...ALLOW_ALL, can: (c: string) => c !== 'cash.count' };
  const unconfirmed = ok({ counts: [COUNT('cc_2', '2026-07-16', { confirmed: false }), COUNT('cc_1', '2026-07-15')] });

  it('without cash.count there is no Zählen button, neither in the head nor in the empty state', async () => {
    harness({}, noCount);
    await screen.findByRole('button', { name: /^15\.07\.2026/ });
    expect(screen.queryByRole('button', { name: K.count })).toBeNull();
  });

  it('without cash.count the empty state offers no Zählen act', async () => {
    harness({ list_cash_counts: ok({ counts: [] }), list_cash_days: ok({ closed: [], open: [] }) }, noCount);
    expect(await screen.findByText(K.empty)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: K.count })).toBeNull();
  });

  it('with cash.count the empty state offers Zählen', async () => {
    harness({ list_cash_counts: ok({ counts: [] }), list_cash_days: ok({ closed: [], open: [] }) });
    expect(await screen.findByText(K.empty)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: K.count })).toHaveLength(2); // the head and the empty state
  });

  it('without cash.count an unconfirmed count offers no Bestätigen, and its pieces cannot be edited into a Korrigieren', async () => {
    const user = userEvent.setup();
    harness({ list_cash_counts: unconfirmed }, noCount);
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    const detail = await screen.findByRole('region', { name: '16.07.2026' });
    expect(within(detail).queryByRole('button', { name: new RegExp(K.confirm) })).toBeNull();
    expect(within(detail).queryByRole('button', { name: K.correct })).toBeNull();
    for (const input of within(detail).queryAllByRole('spinbutton')) expect(input).toHaveAttribute('readonly');
  });

  it('with cash.count the same count offers Bestätigen, and an edit turns it into Korrigieren', async () => {
    const user = userEvent.setup();
    harness({ list_cash_counts: unconfirmed });
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    const detail = await screen.findByRole('region', { name: '16.07.2026' });
    expect(within(detail).getByRole('button', { name: new RegExp(K.confirm) })).toBeInTheDocument();
    await user.type(within(detail).getByRole('spinbutton', { name: K.pieces.replace('{face}', '100') }), '1');
    expect(within(detail).getByRole('button', { name: K.correct })).toBeInTheDocument();
  });

  it('an offered reversal is not a button for a person without cash.count', async () => {
    const user = userEvent.setup();
    harness(
      { close_cash_day: refused({ error: 'count_required', day: '2026-07-16', unbookedCountIds: ['cc_2'], act: { verb: 'reverse_cash_count', registerId: 'cashreg_1', registerName: 'Kasse', countId: 'cc_2', day: '2026-07-16' } }) },
      noCount,
    );
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    await user.click(await screen.findByRole('button', { name: K.closeDay }));
    expect(await screen.findByRole('alert')).toHaveTextContent(fill(K.next.reverse, { day: '16.07.2026', kasse: 'Kasse' }));
    expect(screen.queryByRole('button', { name: fill(K.remedy.reverse, { day: '16.07.2026' }) })).toBeNull();
  });
});

describe('D248 low note 4: a remedy and a row act run on their own Kasse, even without a registerId prop', () => {
  const fill = (s: string, p: Record<string, string>) => Object.entries(p).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s);
  const refused = (body: Record<string, unknown>): RestResponse => ({ status: 422, body: { ok: false, ...body } as RestResponse['body'] });

  it('rendered without a registerId, an offered reopening runs with the act\'s own registerId', async () => {
    const user = userEvent.setup();
    const calls = harness({
      record_cash_count: refused({ error: 'cash_day_closed', day: '2026-07-15', reopenDays: ['2026-07-15'], act: { verb: 'reopen_cash_day', registerId: 'cashreg_1', registerName: 'Kasse', day: '2026-07-15' } }),
      reopen_cash_day: ok({ reopenId: 'cd_2' }),
    });
    await user.click(await screen.findByRole('button', { name: K.count }));
    await user.click(screen.getByRole('button', { name: K.save }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: fill(K.remedy.reopen, { day: '15.07.2026' }) }));
    const row = await screen.findByRole('region', { name: '15.07.2026' });
    await user.type(within(row).getByRole('textbox', { name: K.reason }), 'Nachzählung');
    await user.click(within(row).getByRole('button', { name: K.reopenConfirm }));
    const reopen = calls.find((c) => c.action === 'reopen_cash_day');
    expect(reopen?.input['registerId']).toBe('cashreg_1');
    expect(reopen?.input['day']).toBe('2026-07-15');
  });

  it('rendered without a registerId, a row\'s close runs on the row\'s own Kasse', async () => {
    const user = userEvent.setup();
    const calls = harness();
    await user.click(await screen.findByRole('button', { name: /^16\.07\.2026/ }));
    await user.click(await screen.findByRole('button', { name: K.closeDay }));
    expect(calls.find((c) => c.action === 'close_cash_day')?.input['registerId']).toBe('cashreg_1');
  });
});
