/**
 * The step «Fremdwährungen» (A22, G22 §11): the figures to the Rappen, the typed rate, the one posting, the reversal,
 * and every state in which nothing may be sent. Invented positions; the shapes are `fx_revaluation`'s own.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import type { ClosingActs } from './acts';
import { checklist, item, month, ok, refuse, step } from './fixtures';
import { FxStep } from './FxStep';
import { parsePeriodView, type PeriodView, type StepView } from './model';

type Input = Record<string, unknown>;
type Handler = RestResponse | ((input: Input) => RestResponse);

/** The engine values the USD position once its rate is recorded: the read of before the posting then carries it. */
const usdAt = (rate: string, revalued: number) => ({ ...USD, rate, rateAsOf: '2026-11-30', revaluedChfMinor: revalued, diffChfMinor: revalued - USD.bookChfMinor });
const EUR = { kind: 'bank', accountId: 'a1', accountNumber: '1021', currency: 'EUR', fcAmountMinor: 1000000, bookChfMinor: 960000, rate: '0.9520', rateAsOf: '2026-11-30', revaluedChfMinor: 952000, diffChfMinor: -8000 };
const USD = { kind: 'creditor', accountId: 'a2', accountNumber: '2000', currency: 'USD', fcAmountMinor: -50000, bookChfMinor: -45000 };
const reval = (over: Input = {}): RestResponse => ok({ periodEnd: '2026-11-30', baseCurrency: 'CHF', positions: [EUR], byCurrency: [], totalUnrealisedMinor: -8000, needsRate: [], unvaluedPositions: [], fingerprint: 'fp_figures', ...over });
const MISSING = reval({ positions: [], totalUnrealisedMinor: 0, needsRate: [{ currency: 'USD', latestAsOf: '2026-08-31' }], unvaluedPositions: [USD] });

function show(handlers: Record<string, Handler>, opts: { code?: string; canPost?: boolean; locked?: string; items?: Input[]; recorded?: RestResponse; view?: Input } = {}) {
  const code = opts.code ?? 'to_book';
  const view = parsePeriodView(month('2026-11', { steps: [step('fx', code === 'booked' ? 'done' : 'open', code)], checklist: checklist('2026-11', opts.items ?? []), ...(opts.view ?? {}) })) as PeriodView;
  const sent: { action: string; input: Input }[] = [];
  const said: (string | undefined)[] = [];
  let undo: (() => Promise<void>) | null = null;
  const all: Record<string, Handler> = { fx_revaluation: reval(), list_exchange_rates: ok({ rates: [] }), record_exchange_rate: ok({ rateId: 'r' }), post_fx_revaluation: ok({ posted: true, runId: 'fx1', reversalDate: '2026-12-01' }), ...handlers };
  const client = new TillClient(async (action, input) => {
    sent.push({ action, input: input as Input });
    if (action === 'fx_revaluation' && opts.recorded !== undefined && sent.some((x) => x.action === 'record_exchange_rate')) return opts.recorded;
    const h = all[action] ?? refuse('unknown_action');
    return typeof h === 'function' ? h(input as Input) : h;
  });
  const acts: ClosingActs = { working: false, refusal: null, write: async () => null, complete: () => undefined, skip: () => undefined, reopen: () => undefined, run: () => undefined, changed: (w, back) => {
    said.push(w);
    undo = back ?? null;
  } };

  const utils = render(
    <MemoryRouter>
      <TillClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <CapabilitiesContext.Provider value={{ whoami: null, can: (c) => c !== 'post' || opts.canPost !== false, refresh: () => undefined }}>
            <FxStep workspaceId="ws_a" view={view} step={view.steps[0] as StepView} locked={opts.locked ?? null} here="/abschluss?period=2026-11&step=fx" acts={acts} dock={null} />
          </CapabilitiesContext.Provider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  const writes = () => sent.filter((s) => /^(post_|record_|exchange_rate_correct|import_|fx_revaluation_reverse)/.test(s.action));
  return { ...utils, writes, said, undo: () => undo, user: userEvent.setup() };
}
const rowText = (mark: string) => (document.querySelector(mark)?.closest('tr')?.textContent ?? '').replace(/ /g, ' ');
/** What the books carry, and what TILL works out: two tables, never one. */
const position = (key: string) => rowText(`[data-position="${key}"]`);
const worth = (key: string) => rowText(`[data-worth="${key}"]`);

describe('the step Fremdwährungen', () => {
  it('shows each position and the unrealised loss to the Rappen', async () => {
    const { container } = show({});
    expect(await screen.findByTestId('fx-total')).toHaveTextContent(/80\.00/);
    expect(position('1021-EUR')).toMatch(/10'000\.00.*9'600\.00$/);
    expect(worth('1021-EUR')).toMatch(/0\.9520.*9'520\.00.*80\.00/);
    // What TILL works out says so, and from what.
    expect(screen.getByTestId('fx-calculated')).toHaveTextContent('Worked out by TILL');
    expect(screen.getByRole('img', { name: 'Balance in foreign currency times the rate, minus the amount in the books.' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a missing rate is a field: nothing posts before it is typed, the figures follow as it is, it stores itself when its field is left, and «Post» only posts', async () => {
    const { user, writes, said } = show({ fx_revaluation: MISSING }, { recorded: reval({ positions: [usdAt('0.8000', -40000)], totalUnrealisedMinor: 5000 }) });
    const field = await screen.findByLabelText('USD as of 30.11.2026');
    const post = screen.getByRole('button', { name: 'Post exchange difference' });
    expect(post).toHaveAccessibleDescription('Enter the rate for USD');
    expect(screen.queryByTestId('fx-total')).toBeNull();
    await user.click(post);
    expect(writes()).toEqual([]);
    await user.type(field, '0.8000');
    // -500.00 USD at 0.8000 is -400.00 against the booked -450.00: a gain of 50.00, by the engine's own conversion.
    expect(screen.getByTestId('fx-total')).toHaveTextContent(/50\.00/);
    await user.click(post);
    await waitFor(() => expect(said).toEqual(['USD 0.8000 stored', 'Booked. Reverses on 01.12.2026.']));
    expect(writes()).toEqual([
      { action: 'record_exchange_rate', input: { workspaceId: 'ws_a', baseCurrency: 'USD', rate: '0.8000', asOf: '2026-11-30', source: 'manual', idempotencyKey: expect.any(String) } },
      { action: 'post_fx_revaluation', input: { workspaceId: 'ws_a', periodEnd: '2026-11-30', seen: 'fp_figures', idempotencyKey: expect.any(String) } },
    ]);
  });

  it('while a rate is missing the open position stays named, with its book value and no new value', async () => {
    show({ fx_revaluation: MISSING });
    await screen.findByLabelText('USD as of 30.11.2026');
    expect(position('2000-USD')).toMatch(/2000 .*USD.*500\.00.*450\.00$/);
    expect(screen.queryByTestId('fx-calculated')).toBeNull();
  });

  it('without the right to post, a missing rate is shown and cannot be typed', async () => {
    show({ fx_revaluation: MISSING }, { canPost: false });
    expect(await screen.findByLabelText('USD as of 30.11.2026')).toBeDisabled();
  });

  it('what is no rate is marked and never sent', async () => {
    const { user, writes } = show({ fx_revaluation: MISSING });
    const field = await screen.findByLabelText('USD as of 30.11.2026');
    await user.type(field, 'abc');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    expect(writes()).toEqual([]);
  });

  it('a gain the company leaves out is not in the total', async () => {
    show({ fx_revaluation: reval({ positions: [EUR, usdAt('0.8000', -40000)], gainsLeftOutMinor: 5000 }) });
    expect(await screen.findByTestId('fx-total')).toHaveTextContent(/80\.00/);
  });

  it('a rate recorded for the very day is a fact, not a field', async () => {
    show({});
    await screen.findByTestId('fx-total');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.querySelector('[data-currency="EUR"]')).toHaveTextContent('0.9520');
  });

  it('a rate far from the last one is stored, and the step says both (SA-S5)', async () => {
    const warnings = [{ code: 'rate_far_from_last', baseCurrency: 'USD', rate: '8.0000', lastRate: '0.8000', lastAsOf: '2026-10-31', percent: 10 }];
    const { user, said } = show({ fx_revaluation: MISSING, record_exchange_rate: ok({ rateId: 'r', warnings }) });
    await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '8.0000');
    await user.tab();
    await waitFor(() => expect(said).toEqual(['The rate 8.0000 for USD is stored, but far from the last one: 0.8000 on 31.10.2026.']));
  });

  it('a far rate typed and booked with one click is said beside the posting (SA-S5)', async () => {
    const warnings = [{ code: 'rate_far_from_last', baseCurrency: 'USD', rate: '0.9', lastRate: '0.8000', lastAsOf: '2026-10-31', percent: 10 }];
    const { user, said } = show({ fx_revaluation: MISSING, record_exchange_rate: ok({ rateId: 'r', warnings }) }, { recorded: reval({ positions: [usdAt('0.8000', -40000)], totalUnrealisedMinor: 5000 }) });
    await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '0.8');
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    await waitFor(() => expect(said.at(-1)).toMatch(/^Booked\..* The rate 0\.9 for USD is stored, but far from the last one: 0\.8000 on 31\.10\.2026\.$/));
  });

  it('a refused rate posts nothing after it', async () => {
    const { user, writes } = show({ fx_revaluation: MISSING, record_exchange_rate: refuse('rate_conflict') });
    await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '0.8');
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Another rate is already recorded for this day.');
    expect(writes().every((w) => w.action === 'record_exchange_rate')).toBe(true);
  });

  it('asking again after an answer that never came is the same write: the key does not change', async () => {
    const { user, writes } = show({ post_fx_revaluation: { status: 0, body: { ok: false, error: 'transport_error' } } });
    await screen.findByTestId('fx-total');
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('There was no answer. First check what this step shows now.');
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[0]?.input.idempotencyKey).toBe(writes()[1]?.input.idempotencyKey);
  });

  it.each([
    ['without the right to post', { canPost: false }, /right/i],
    ['in a locked month', { locked: 'November 2026: soft' }, /November 2026: soft/],
  ])('PADLOCK: %s the posting is off, says why, and sends nothing', async (_n, opts, why) => {
    const { user, writes } = show({}, opts);
    await screen.findByTestId('fx-total');
    const post = screen.getByRole('button', { name: 'Post exchange difference' });
    expect(post).toHaveAttribute('aria-disabled', 'true');
    expect(post).toHaveAccessibleDescription(why);
    await user.click(post);
    expect(writes()).toEqual([]);
  });

  it('the figures typed for follow the engine\'s own rounding, up from the half', async () => {
    // 1.00 USD at 0.8050 is 80.5 Rappen: 81, never 80.
    const { user } = show({ fx_revaluation: reval({ positions: [], totalUnrealisedMinor: 0, needsRate: [{ currency: 'USD', latestAsOf: null }], unvaluedPositions: [{ ...USD, fcAmountMinor: 100, bookChfMinor: 90 }] }) });
    await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '0.8050');
    expect(worth('2000-USD')).toMatch(/0\.81/);
  });

  it('never books a figure nobody saw: changed since, it is shown first and booked on the next click', async () => {
    let reads = 0;
    const { user, writes } = show({ fx_revaluation: () => ((reads += 1) === 1 ? reval() : reval({ positions: [{ ...EUR, rate: '0.9000', revaluedChfMinor: 900000, diffChfMinor: -60000 }], totalUnrealisedMinor: -60000 })) });
    await user.click(await screen.findByRole('button', { name: 'Post exchange difference' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The figures have changed. Check them, then book.');
    expect(writes()).toEqual([]);
    expect(await screen.findByTestId('fx-total')).toHaveTextContent(/600\.00/);
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    await waitFor(() => expect(writes().map((w) => w.action)).toEqual(['post_fx_revaluation']));
  });

  it('the second half of a double click books nothing: it was aimed at the figures before', async () => {
    let reads = 0;
    const { user, writes } = show({ fx_revaluation: () => ((reads += 1) === 1 ? reval() : reval({ positions: [{ ...EUR, rate: '0.9000', revaluedChfMinor: 900000, diffChfMinor: -60000 }], totalUnrealisedMinor: -60000 })) });
    await user.dblClick(await screen.findByRole('button', { name: 'Post exchange difference' }));
    await screen.findByRole('alert');
    expect(writes()).toEqual([]);
  });

  it('a period that still runs books nothing: its one posting would be spent on a guess', async () => {
    const { user, writes } = show({}, { view: { phase: 'running', openSteps: null } });
    const post = await screen.findByRole('button', { name: 'Post exchange difference' });
    expect(post).toHaveAttribute('aria-disabled', 'true');
    expect(post).toHaveAccessibleDescription('From 01.12.2026');
    await user.click(post);
    expect(writes()).toEqual([]);
  });

  it('a reversed valuation offers no second posting and says that there is only one', async () => {
    show({}, { code: 'reversed' });
    expect(await screen.findByText(/can be booked only once/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post exchange difference' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a recorded rate is text with its day and its source; the field beside it is empty and the person\'s own', async () => {
    const { user } = show({
      fx_revaluation: reval({ positions: [{ ...EUR, rateAsOf: '2026-11-28' }] }),
      list_exchange_rates: ok({ rates: [{ id: 'r1', baseCurrency: 'EUR', quoteCurrency: 'CHF', rate: '0.9520', asOf: '2026-11-28', source: 'rate_api', method: null, provenance: null }] }),
    });
    const field = await screen.findByLabelText('EUR as of 30.11.2026');
    expect(field).toHaveValue('');
    expect(document.querySelector('[data-currency="EUR"]')).toHaveTextContent(/0\.9520.*28\.11\.2026, Rate feed/);
    await user.type(field, '0.9000');
    expect(worth('1021-EUR')).toMatch(/0\.9000.*9'000\.00/);
    await user.clear(field);
    expect(worth('1021-EUR')).toMatch(/0\.9520.*9'520\.00/);
  });

  describe('a typed rate stores itself (D315)', () => {
    const own = (rate: string) => ok({ rates: [{ id: 'r1', baseCurrency: 'EUR', quoteCurrency: 'CHF', rate, asOf: '2026-11-30', source: 'manual', method: null, provenance: null }] });
    const MINE = { fx_revaluation: reval(), list_exchange_rates: own('0.9520') };

    it('left unchanged it writes nothing; changed it is corrected, and the way back restores what stood before', async () => {
      const { user, writes, said, undo } = show({ ...MINE, exchange_rate_correct: ok({ rateId: 'r1' }) });
      const field = await screen.findByLabelText('EUR as of 30.11.2026');
      expect(field).toHaveValue('0.9520');
      await user.click(field);
      await user.tab();
      expect(writes()).toEqual([]);
      await user.clear(field);
      await user.type(field, '0.95{Enter}');
      await waitFor(() => expect(said).toEqual(['EUR 0.95 stored']));
      expect(writes()).toEqual([{ action: 'exchange_rate_correct', input: { workspaceId: 'ws_a', rateId: 'r1', rate: '0.95', idempotencyKey: expect.any(String) } }]);
      await act(async () => undo()?.());
      expect(writes()[1]).toEqual({ action: 'exchange_rate_correct', input: { workspaceId: 'ws_a', rateId: 'r1', rate: '0.9520', idempotencyKey: expect.any(String) } });
    });

    it('the way back of a new rate takes it away again', async () => {
      const { user, writes, undo } = show({ fx_revaluation: MISSING, exchange_rate_correct: ok({ rateId: 'r' }) });
      await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '0.8');
      await user.tab();
      await waitFor(() => expect(undo()).not.toBeNull());
      await act(async () => undo()?.());
      expect(writes().map((w) => [w.action, w.input.rate])).toEqual([['record_exchange_rate', '0.8'], ['exchange_rate_correct', null]]);
    });

    it('«Undo» pressed over a rate that is typed and not stored yet takes back that one change only', async () => {
      let rate = '0.9520';
      const { user, writes, undo } = show({ ...MINE, fx_revaluation: () => reval({ positions: [{ ...EUR, rate }] }), list_exchange_rates: () => own(rate), exchange_rate_correct: (i) => ((rate = String(i.rate)), ok({ rateId: 'r1' })) });
      const field = await screen.findByLabelText('EUR as of 30.11.2026');
      await user.clear(field);
      await user.type(field, '0.95{Enter}');
      await waitFor(() => expect(undo()).not.toBeNull());
      const button = undo();
      const again = await screen.findByLabelText('EUR as of 30.11.2026');
      await user.clear(again);
      await user.type(again, '0.94');
      // The click leaves the field first, which stores it, and then asks for the way back it was drawn with.
      await act(async () => {
        again.blur();
        await button?.();
      });
      expect(writes().map((w) => w.input.rate)).toEqual(['0.95', '0.94', '0.95']);
      expect(await screen.findByLabelText('EUR as of 30.11.2026')).toHaveValue('0.95');
    });

    it('an open proposal that uses the rate is named as the reason; what was recorded is read again after a refusal', async () => {
      let reads = 0;
      const { user } = show({ ...MINE, list_exchange_rates: () => ((reads += 1), own('0.9520')), exchange_rate_correct: refuse('rate_in_use', { usedBy: 'agent_action' }) });
      const field = await screen.findByLabelText('EUR as of 30.11.2026');
      const before = reads;
      await user.clear(field);
      await user.type(field, '0.9{Enter}');
      expect(await screen.findByRole('alert')).toHaveTextContent('An open proposal uses this rate. Decide it first.');
      expect(reads).toBeGreaterThan(before);
    });

    it('figures that moved at the last moment are not booked: they are read again and it says so', async () => {
      const { user } = show({ ...MINE, post_fx_revaluation: refuse('figures_changed') });
      await user.click(await screen.findByRole('button', { name: 'Post exchange difference' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('The figures have changed. Check them, then book.');
    });

    it('while it books, no rate can be typed', async () => {
      let answer: (r: RestResponse) => void = () => undefined;
      const { user, said } = show({ ...MINE, post_fx_revaluation: (() => new Promise<RestResponse>((r) => { answer = r; })) as unknown as Handler });
      await user.click(await screen.findByRole('button', { name: 'Post exchange difference' }));
      await waitFor(() => expect(screen.getByLabelText('EUR as of 30.11.2026')).toBeDisabled());
      await act(async () => answer(ok({ posted: true, runId: 'fx1', reversalDate: '2026-12-01' })));
      await waitFor(() => expect(said).toHaveLength(1));
    });

    it('emptied it is taken away; a rate a booking uses comes back with the reason', async () => {
      const { user, writes } = show({ ...MINE, exchange_rate_correct: refuse('rate_in_use', { usedBy: 'journal_line' }) });
      const field = await screen.findByLabelText('EUR as of 30.11.2026');
      await user.clear(field);
      await user.tab();
      expect(await screen.findByRole('alert')).toHaveTextContent('A booking already uses this rate. It stays as it is.');
      expect(writes().map((w) => w.input.rate)).toEqual([null]);
      expect(await screen.findByLabelText('EUR as of 30.11.2026')).toHaveValue('0.9520');
    });
  });

  describe('the published rates', () => {
    const FEED = { describe_rate_feed: ok({ recommended: { method: 'daily', name: 'x', endpoint: 'https://rates.example/api/xmldaily' } }) };
    const file = () => new File(['<wechselkurse/>'], 'kurse.xml', { type: 'text/xml' });

    it('names the series and asks for the working day before the period end; the file is read for the currencies of the step', async () => {
      const { user, writes, said } = show({ fx_revaluation: MISSING, ...FEED, import_exchange_rates: ok({ imported: [{ currency: 'USD', asOf: '2026-11-30', rate: '0.8', created: true }] }) });
      // 30.11.2026 is a Monday: its rate was published on Friday, the 27th.
      expect(await screen.findByRole('link', { name: 'Daily rates of the BAZG' })).toHaveAttribute('href', 'https://rates.example/api/xmldaily?d=20261127');
      expect(screen.getByRole('button', { name: 'Read rate file' })).toBeInTheDocument();
      await user.upload(screen.getByTestId('rate-file'), file());
      await waitFor(() => expect(said).toEqual(['Rates as of 30.11.2026 read: USD']));
      expect(writes()).toEqual([{ action: 'import_exchange_rates', input: { workspaceId: 'ws_a', payload: '<wechselkurse/>', series: 'daily', currencies: ['USD'], idempotencyKey: expect.any(String) } }]);
    });

    it('a file of another day is stored, and the words say which day it holds', async () => {
      const { user, said } = show({ fx_revaluation: MISSING, ...FEED, import_exchange_rates: ok({ imported: [{ currency: 'USD', asOf: '2026-11-20', rate: '0.8', created: true }, { currency: 'USD', asOf: '2026-11-19', rate: '0.8', created: true }] }) });
      await user.upload(await screen.findByTestId('rate-file'), file());
      await waitFor(() => expect(said).toHaveLength(1));
      expect(said[0]).toBe('Rates as of 20.11.2026 read: USD');
    });

    it('a file without a rate for the step says so, and a book without a published series offers none', async () => {
      const { user, said, unmount } = show({ fx_revaluation: MISSING, ...FEED, import_exchange_rates: ok({ imported: [] }) });
      await user.upload(await screen.findByTestId('rate-file'), file());
      expect(await screen.findByRole('alert')).toHaveTextContent('No rate for USD in this file.');
      expect(said).toEqual([]);
      unmount();
      show({ fx_revaluation: MISSING, describe_rate_feed: ok({ recommended: null }) });
      await screen.findByLabelText('USD as of 30.11.2026');
      expect(screen.queryByRole('button', { name: 'Read rate file' })).toBeNull();
    });

    it('PADLOCK: without the right to post nothing is read in', async () => {
      const { user, writes } = show({ fx_revaluation: MISSING, ...FEED }, { canPost: false });
      const act = await screen.findByRole('button', { name: 'Read rate file' });
      expect(act).toHaveAttribute('aria-disabled', 'true');
      await user.click(act);
      expect(writes()).toEqual([]);
    });
  });

  it.each([
    [true, 'to_book', 1],
    [false, 'reversed', 0],
  ])('a reversed revaluation is offered again where the company allows it (%s)', async (again, code, buttons) => {
    const gone = item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'posting', status: 'open', probeResult: { key: 'post_fx_revaluation', found: false, reason: null, entryIds: ['e1', 'e2'], reversalDate: '2026-12-01', detail: { runId: 'fx1', reversedBy: ['e2'], again } } });
    const { user, writes } = show({ post_fx_revaluation: ok({ reversalDate: '2026-12-01' }) }, { code, items: [gone] });
    await screen.findByTestId('fx-calculated');
    const post = screen.queryAllByRole('button', { name: 'Post exchange difference' });
    expect(post).toHaveLength(buttons);
    if (post[0] !== undefined) {
      await user.click(post[0]);
      await waitFor(() => expect(writes()).toEqual([{ action: 'post_fx_revaluation', input: { workspaceId: 'ws_a', periodEnd: '2026-11-30', seen: 'fp_figures', idempotencyKey: expect.any(String) } }]));
    }
  });

  it('the year reads its own posting: its step says «complete», and the reversal stands there all the same', async () => {
    const booked = item('fx_posted', { verb: 'post_fx_revaluation', evidenceKind: 'posting', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1' } } });
    show({}, { code: 'complete', items: [booked] });
    expect(await screen.findByRole('button', { name: 'Reverse' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post exchange difference' })).toBeNull();
  });

  it('a booked revaluation says when it reverses, offers no second posting, and is reversed behind a question', async () => {
    const booked = item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'verb_result', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1' } } });
    const { user, writes } = show({ fx_revaluation_reverse: ok({}) }, { code: 'booked', items: [booked] });
    expect(await screen.findByText('Reverses on 01.12.2026')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post exchange difference' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reverse' }));
    expect(writes()).toEqual([]);
    const buttons = await screen.findAllByRole('button', { name: 'Reverse' });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    await waitFor(() => expect(writes()).toEqual([{ action: 'fx_revaluation_reverse', input: { workspaceId: 'ws_a', runId: 'fx1', idempotencyKey: expect.any(String) } }]));
  });

  it.each([
    ['without the right to post', { canPost: false }],
    ['in a locked month', { locked: 'November 2026: soft' }],
  ])('PADLOCK: %s the revaluation is not reversed', async (_n, opts) => {
    const booked = item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'verb_result', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1' } } });
    const { user, writes } = show({ fx_revaluation_reverse: ok({}) }, { code: 'booked', items: [booked], ...opts });
    const reverse = await screen.findByRole('button', { name: 'Reverse' });
    expect(reverse).toHaveAttribute('aria-disabled', 'true');
    await user.click(reverse);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('a rate whose recording was never answered is recorded again under the same key, and nothing posts before it', async () => {
    const { user, writes } = show({ fx_revaluation: MISSING, record_exchange_rate: { status: 0, body: { ok: false, error: 'transport_error' } } });
    await user.type(await screen.findByLabelText('USD as of 30.11.2026'), '0.8000');
    for (let n = 1; n <= 2; n += 1) {
      await user.click(await screen.findByRole('button', { name: 'Post exchange difference' }));
      await waitFor(() => expect(writes().length).toBeGreaterThan(n));
      await screen.findByRole('alert');
    }
    for (const w of writes()) expect(w).toEqual(writes()[0]);
    expect(writes()[0]?.action).toBe('record_exchange_rate');
  });

  it('a reversal asked again after a lost answer carries the same key', async () => {
    const booked = item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'verb_result', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1' } } });
    const { user, writes } = show({ fx_revaluation_reverse: { status: 0, body: { ok: false, error: 'transport_error' } } }, { code: 'booked', items: [booked] });
    for (let n = 1; n <= 2; n += 1) {
      await user.click(await screen.findByRole('button', { name: 'Reverse' }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reverse' }));
      await waitFor(() => expect(writes()).toHaveLength(n));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(writes()[1]?.input).toEqual(writes()[0]?.input);
  });

  const LEFT = { kind: 'bank', accountId: 'a3', accountNumber: '1025', currency: 'EUR', bookChfMinor: 600000, diffChfMinor: -600000 };
  const NAMED = { kind: 'bank', accountId: 'a4', accountNumber: '1026', currency: 'EUR', fcAmountMinor: 100000, bookChfMinor: 96000, reason: 'foreign_balance_unknown', unknownChfMinor: 5000 };

  it('francs left on an emptied account are booked to zero, without asking for a rate', async () => {
    const { user, writes, said } = show({
      fx_revaluation: reval({ positions: [], totalUnrealisedMinor: -600000, residuals: [LEFT], totalResidualMinor: -600000 }),
      post_fx_revaluation: ok({ posted: true, runId: 'fx1', entryId: null, reversalDate: null, residualEntryId: 'e2' }),
    });
    expect(await screen.findByTestId('fx-total')).toHaveTextContent(/6'000\.00/);
    expect(position('1025-EUR')).toMatch(/0\.00.*6'000\.00$/);
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Post exchange difference' }));
    await waitFor(() => expect(said).toEqual(['Booked.']));
    expect(writes()).toHaveLength(1);
  });

  it('an account nobody can be sure of is named with its reason, and a person decides in its row', async () => {
    const decided: Input[] = [];
    const { container, user, said, undo } = show({
      fx_revaluation: () => reval({ unvaluedPositions: decided.length % 2 === 1 ? [] : [NAMED] }),
      update_account: (input) => {
        decided.push(input);
        return ok({});
      },
    });
    await screen.findByTestId('fx-total');
    expect(rowText('[data-undecided="1026-EUR"]')).toMatch(/1026.*amount without a foreign currency.*50\.00/);
    // It is in no total and stops no booking.
    expect(position('1026-EUR')).toBe('');
    expect(screen.getByRole('button', { name: 'Post exchange difference' })).not.toHaveAttribute('aria-disabled');
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole('combobox', { name: /1026/ }));
    await user.click(screen.getByRole('option', { name: 'Never post' }));
    await waitFor(() => expect(said).toEqual(['1026: Never post']));
    expect(decided).toEqual([{ workspaceId: 'ws_a', accountId: 'a4', fxRevaluation: 'never' }]);
    expect(document.querySelector('[data-undecided]')).toBeNull();
    await act(async () => undo()?.());
    expect(decided[1]).toEqual({ workspaceId: 'ws_a', accountId: 'a4', fxRevaluation: 'auto' });
    await waitFor(() => expect(document.querySelector('[data-undecided]')).not.toBeNull());
  });

  it('a row shows what is set on its account, and an undo puts back that setting, not the default', async () => {
    let mode = 'always';
    const decided: unknown[] = [];
    const { user, said, undo } = show({
      fx_revaluation: () => reval({ unvaluedPositions: [{ ...NAMED, reason: 'hand_lines_unclear', unknownChfMinor: undefined, fxRevaluation: mode }] }),
      update_account: (input) => {
        mode = String(input.fxRevaluation);
        decided.push(input.fxRevaluation);
        return ok({});
      },
    });
    await screen.findByTestId('fx-total');
    const box = () => screen.getByRole('combobox', { name: /1026/ });
    expect(box()).toHaveTextContent('Always post');
    // The same choice again is no change, so it is neither sent nor said.
    await user.click(box());
    await user.click(screen.getByRole('option', { name: 'Always post' }));
    expect(decided).toEqual([]);
    await user.click(box());
    await user.click(screen.getByRole('option', { name: 'Never post' }));
    await waitFor(() => expect(said).toEqual(['1026: Never post']));
    await act(async () => undo()?.());
    expect(decided).toEqual(['never', 'always']);
    await waitFor(() => expect(box()).toHaveTextContent('Always post'));
  });

  it.each([[1000, 5], [640, 3], [330, 3]] as const)('at %i px the table of what is not valued has %i columns, and nothing is lost below the name', async (room, columns) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
    try {
      show({ fx_revaluation: reval({ unvaluedPositions: [NAMED] }) });
      await screen.findByTestId('fx-total');
      const row = () => document.querySelector('[data-undecided="1026-EUR"]')?.closest('tr') as HTMLElement;
      await waitFor(() => expect(row().children).toHaveLength(columns));
      expect(row()).toHaveTextContent(/1026.*amount without a foreign currency.*CHF \+?50\.00/);
      expect(/50\.00/.test(row().children[0]?.textContent ?? '')).toBe(columns === 3);
      expect(screen.getByRole('combobox', { name: /1026/ })).toHaveTextContent('Automatic');
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  describe('an account valued by a person says what its value leaves out', () => {
    const ALWAYS = { ...EUR, accountId: 'a9', fxRevaluation: 'always' };
    const booked = item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'verb_result', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1' } } });
    it.each([
      [{ accountNumber: '1100', kind: 'debtor', gapChfMinor: 47500 }, /^1100 Receivable.*does not match the open items.*CHF \+?475\.00/],
      [{ accountNumber: '2000', kind: 'creditor', gapChfMinor: -950 }, /^2000 Payable.*does not match the open items.*CHF.*9\.50/],
      [{ accountNumber: '1025', unknownChfMinor: 5000, unknownCause: 'no_foreign_amount' }, /^1025 Bank.*amount without a foreign currency.*CHF \+?50\.00/],
      [{ accountNumber: '1026', kind: 'money', unknownChfMinor: 8000, unknownCause: 'other_currency' }, /^1026 Money account.*amount in another currency.*CHF \+?80\.00/],
      [{ accountNumber: '1025', unknownChfMinor: 13000, unknownCause: 'not_told' }, /^1025 Bank.*reason not in the books.*CHF \+?130\.00/],
      [{ accountNumber: '1025', unknownChfMinor: 0, unknownCause: 'no_foreign_amount' }, /^1025 Bank.*amount without a foreign currency.*CHF \+?0\.00/],
    ])('%o, before the booking and after it', async (more, words) => {
      for (const opts of [{}, { code: 'booked', items: [booked] }]) {
        const { unmount } = show({ fx_revaluation: reval({ positions: [{ ...ALWAYS, ...more }] }) }, opts);
        await screen.findByTestId('fx-total');
        const row = document.querySelector(`[data-undecided="${more.accountNumber}"]`)?.closest('tr');
        expect((row?.textContent ?? '').replace(/\s+/g, ' ')).toMatch(words);
        expect(screen.getByRole('combobox', { name: new RegExp(more.accountNumber) })).toHaveTextContent('Always post');
        unmount();
      }
    });

    it('is one row for the account, whatever currencies it holds, and also while a rate is missing', async () => {
      const gap = { accountNumber: '1100', kind: 'debtor', gapChfMinor: 5000 };
      const first = show({ fx_revaluation: reval({ positions: [{ ...ALWAYS, ...gap }, { ...ALWAYS, ...gap, currency: 'USD' }] }) });
      await screen.findByTestId('fx-total');
      expect(document.querySelectorAll('[data-undecided]')).toHaveLength(1);
      // Account, reason, francs, setting: no column for a foreign amount no row has.
      expect(document.querySelector('[data-undecided="1100"]')?.closest('tr')?.children).toHaveLength(4);
      first.unmount();
      show({ fx_revaluation: reval({ positions: [], unvaluedPositions: [{ ...ALWAYS, ...gap, reason: 'needs_rate' }] }) });
      await waitFor(() => expect(document.querySelectorAll('[data-undecided="1100"]')).toHaveLength(1));
    });

    it('two currencies of one account that does not match say its francs once', async () => {
      const gap = { ...NAMED, accountNumber: '1100', kind: 'debtor', reason: 'items_do_not_match', unknownChfMinor: undefined, gapChfMinor: 5000 };
      show({ fx_revaluation: reval({ unvaluedPositions: [gap, { ...gap, currency: 'USD' }] }) });
      await screen.findByTestId('fx-total');
      expect(document.querySelectorAll('[data-undecided^="1100-"]')).toHaveLength(2);
      expect([...document.querySelectorAll('[data-undecided^="1100-"]')].filter((r) => /50\.00/.test(r.closest('tr')?.textContent ?? ''))).toHaveLength(1);
    });
  });

  it('an account decided after the booking stays named, and the way is to reverse and post again', async () => {
    const run = (again: boolean) => item('fx_revalued', { verb: 'post_fx_revaluation', evidenceKind: 'verb_result', status: 'done', probeResult: { key: 'post_fx_revaluation', found: true, reason: null, entryIds: ['e1'], reversalDate: '2026-12-01', detail: { runId: 'fx1', again, notValued: 1, notInRun: [{ accountNumber: '1021', currency: 'EUR' }] } } });
    const first = show({}, { code: 'not_valued', items: [run(true)] });
    await screen.findByTestId('fx-total');
    expect(rowText('[data-undecided="1021-EUR"]')).toMatch(/10'000\.00.*missing from the booking: reverse, post again.*80\.00/);
    expect(screen.queryByRole('combobox', { name: /1021/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reverse' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post exchange difference' })).toBeNull();
    first.unmount();
    // A company that revalues a day only once is not sent into a dead end.
    show({}, { code: 'not_valued', items: [run(false)] });
    await screen.findByTestId('fx-total');
    expect(rowText('[data-undecided="1021-EUR"]')).not.toMatch(/post again/);
  });

  it('hand lines beside the items they may belong to are a row of their own, with their amount', async () => {
    show({ fx_revaluation: reval({ unvaluedPositions: [{ ...NAMED, reason: 'items_do_not_match', gapChfMinor: 100, unknownChfMinor: undefined }, { ...NAMED, fcAmountMinor: 77700, reason: 'hand_lines_unclear', unknownChfMinor: undefined }, { ...NAMED, accountNumber: '1180', reason: 'kind_unknown' }] }) });
    await screen.findByTestId('fx-total');
    expect(document.querySelectorAll('[data-undecided="1026-EUR"]')).toHaveLength(2);
    expect(screen.getByText('may already be in the open items').closest('tr')).toHaveTextContent(/777\.00/);
    expect(rowText('[data-undecided="1180-EUR"]')).toMatch(/kind of account not known/);
  });

  it('when nothing can be booked, the named account stands alone and there is no button to post', async () => {
    show({ fx_revaluation: reval({ positions: [], totalUnrealisedMinor: 0, unvaluedPositions: [NAMED] }) }, { code: 'not_valued', canPost: false });
    expect(await screen.findByText('amount without a foreign currency')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post exchange difference' })).toBeNull();
  });
});
