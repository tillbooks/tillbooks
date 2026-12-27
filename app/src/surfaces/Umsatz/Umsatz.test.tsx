/**
 * A42, D203 and turnover-2, Umsatz: the board (its default, a value and its bookings, the editor, another place, undo,
 * back to the default), the five views, the period with its own range, the settlements with their two checks and
 * derivation, ignore and include with no reason asked, Buchen only with something to book (the same range and digest),
 * the calm start without a source, the Regeln tab, the states and axe.
 * Synthetic data only (invented platform, payers, ids and amounts).
 */
import { describe, it, expect } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { axe } from 'jest-axe';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { UmsatzPage, reviewedPart } from './Umsatz';
import { shiftPeriod, periodAround, periodOptions, periodFromSearch } from './PageTools';
import { toBookOf, type Review, type ReviewRow, type Derivation } from './Settlements';
import { boardRoutes, WAITING } from './board.test-support';
import { shareWords, type ChartData } from './boardModel';
import { deltaWords, hintOf } from './BoardCard';
import { payoutRulesOf, sourcesOf, startWords } from './Rules';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

/** A book's own clearing account (Durchlaufkonto): not part of the shipped chart, created per workspace. */
const BOOK_OWN_CLEARING = { number: '1095', id: 'acc_1095', name: 'Durchlaufkonto', type: 'asset' };

const row = (eventId: string, extra: Partial<ReviewRow> = {}): ReviewRow => ({
  eventId,
  kind: 'sale',
  day: '2026-07-14',
  outsidePeriod: false,
  amountMinor: 5405,
  netMinor: 5000,
  vatMinor: 405,
  counterparty: { email: 'lena.beispiel@kurswerk.example', name: 'Lena Beispiel', masked: false, document: 'KW-R-2001', chargeId: 'ch_inv_2001' },
  test: false,
  included: true,
  inclusion: { state: 'included', source: 'default', reason: null, actor: null, at: null },
  status: 'to_book',
  reason: null,
  code: null,
  sentence: null,
  entryId: null,
  vatPostedMinor: 405,
  toggleable: true,
  includeVia: 'inclusion',
  derivation: null,
  ...extra,
});

/** An invented derivation: net 50.00, platform fee 9.9 % = 4.95, processing fee 1.08, coach 43.97 = self-bill. */
const derivation = (extra: Partial<Derivation> = {}): Derivation => ({
  derivedFrom: 'kurswerk_transaction',
  sellerRole: 'deemed_supplier',
  vatRule: 'ch_standard_8_1',
  vatRatePercent: '8.1',
  platformFee: { bp: 990, amountMinor: 495, waived: false, waiverReason: null },
  processingFeeMinor: 108,
  processingFeeSource: 'fee_transaction',
  payoutNetMinor: 5000,
  coachPayoutExpectedMinor: 4397,
  selfBill: { number: 'KW-G-2001', amountMinor: 4397, hasVat: null },
  coachTransferMinor: 4397,
  coachPayoutAdjustmentMinor: 0,
  coachVatRegistered: false,
  ids: { bookingId: 'kw_bk_2001', sessionId: 'kw_ss_2001', liveSessionId: null, paymentIntentId: 'pi_inv_2001', chargeId: 'ch_inv_2001', transferId: 'tr_inv_2001', payoutId: 'po_inv_1' },
  stated: { ok: true, diffMinor: 0 },
  till: true,
  ok: true,
  refsTrimmed: false,
  ...extra,
});

const REVIEW: Review = {
  mode: 'feed',
  system: 'Kurswerk',
  processor: 'Zahlfix',
  period: { from: '2026-07-01', to: '2026-09-30', unit: 'quarter' },
  reviewSha256: 'a'.repeat(64),
  rows: [
    row('kw:sale:2001', { derivation: derivation() }),
    row('kw:sale:2101', {
      derivation: derivation({ platformFee: { bp: 0, amountMinor: 0, waived: true, waiverReason: 'new_coach_window' }, stated: { ok: null, diffMinor: null }, till: null, ok: null, coachTransferMinor: null, selfBill: { number: null, amountMinor: null, hasVat: null } }),
      test: true,
      included: false,
      inclusion: { state: 'ignored', source: 'test_default', reason: null, actor: null, at: null },
      status: 'skipped',
      reason: 'test_event',
      sentence: 'the event belongs to a test payment',
      vatPostedMinor: 0,
      includeVia: 'not_test',
      counterparty: { email: null, name: null, masked: false, document: null, chargeId: 'ch_inv_2101' },
    }),
    row('zf_po_1', { kind: 'bank_payout', amountMinor: -3297, netMinor: -3297, vatMinor: null, status: 'skipped', reason: 'template_skip', toggleable: false, vatPostedMinor: 0, counterparty: { email: null, name: null, masked: false, document: null, chargeId: null } }),
  ],
  toBook: 1,
  totals: {
    turnoverNetMinor: 5000,
    outputVat: { amountMinor: 405, formLines: ['303'] },
    inputVat: { amountMinor: 8, formLines: ['405'] },
    ignored: { events: 0, vatMinor: 0 },
    test: { events: 1, vatMinor: 162 },
    notBooked: { events: 0, vatMinor: 0 },
  },
  checks: {
    payouts: { state: 'ok', payouts: [{ eventId: 'zf_po_1', day: '2026-07-16', basis: 'refs', restMinor: 0, testRestMinor: 0, skippedRestMinor: 0, unexplainedMinor: null }] },
    vat: { state: 'differs', statedMinor: 567, bookedMinor: 405, differing: ['kw:sale:2201'] },
  },
  warnings: ['Eine Zahlung ohne Datensatz (erfunden).'],
};

const PERIODS = {
  unit: 'quarter',
  periods: [
    { from: '2026-04-01', to: '2026-06-30', state: 'booked', booked: 4, waiting: 0, observed: 6 },
    { from: '2026-07-01', to: '2026-09-30', state: 'to_book', booked: 2, waiting: 1, observed: 4 },
  ],
};

type Route = RestResponse | ((input: Record<string, unknown>) => RestResponse);
const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

/** A book whose sources leave nothing to a person: the card «Offen» does not stand. */
const NO_QUESTIONS: Record<string, Route> = {
  settlement_readings: okBody({ sources: [], rows: null, preview: null }),
  settlement_pair_questions: okBody({ pairs: [], waiting: [], toBook: [], pair: null }),
  settlement_sale_questions: okBody({ sources: [] }),
};

/** Where the page went, read without adding anything to it. */
let at = '';
let query = '';
let from: unknown = null;
function At() {
  const here = useLocation();
  at = here.pathname;
  query = here.search;
  from = here.state;
  return null;
}

function renderPage(routes: Record<string, Route>, caps: Capabilities = ALLOW_ALL, prefs: Record<string, string> = {}, address = '/umsatz') {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const all: Record<string, Route> = { ...boardRoutes().routes, settlement_periods: okBody(PERIODS), ...NO_QUESTIONS, ...routes };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const route = all[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  };
  const view = render(
    <MemoryRouter initialEntries={[address]}>
      <At />
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <PrefsProvider store={store}>
                <UmsatzPage workspaceId="ws_test" />
              </PrefsProvider>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return { calls, container: view.container, unmount: view.unmount };
}

/** The row of one event, once it stands. */
const event = async (id: string): Promise<HTMLElement> => {
  await waitFor(() => expect(document.querySelector(`[data-event="${id}"]`)).not.toBeNull());
  return document.querySelector(`[data-event="${id}"]`)!.closest('tr') as HTMLElement;
};

/** A setting as `settings_list` answers it, two or three values in words. */
const setting = (key: string, label: string, values: Record<string, string>, value = Object.keys(values)[0]!) => ({
  key,
  value,
  default: Object.keys(values)[0]!,
  overridden: value !== Object.keys(values)[0],
  schema: { type: 'enum', values: Object.keys(values) },
  owningCapability: 'manage_settings',
  section: 'bank',
  description: { en: label, 'de-CH': label },
  presentation: { label: { en: label, 'de-CH': label }, subgroup: { en: 'S', 'de-CH': 'S' }, keywords: [], valueLabels: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { en: v, 'de-CH': v }])) },
});
const SETTINGS = [
  setting('settlement.test_events', 'Testzahlungen', { skip: 'Nicht buchen', book: 'Buchen' }),
  setting('settlement.review_period', 'Zeitraum beim Öffnen von Umsatz', { quarter: 'Quartal', month: 'Monat', year: 'Jahr' }),
];

const reviewRoute = (review: Review = REVIEW): Route => okBody(review as unknown as Record<string, unknown>);

describe('Umsatz (A42)', () => {
  it('shows each event with who paid, its amount and VAT, and what a check found with its words on hover', async () => {
    renderPage({ settlement_review: reviewRoute() });
    expect(within(await event('kw:sale:2001')).getByText('Lena Beispiel')).toBeInTheDocument();
    expect(screen.queryByText('lena.beispiel@kurswerk.example')).toBeNull();
    expect(within(await event('zf_po_1')).getByText('Zahlfix')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Zahlen' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Regeln' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/Jede Auszahlung/)).toBeNull();
    expect(screen.getByLabelText('1 mit anderer MWST: 1 einbezogene Ereignisse tragen eine andere MWST als das Buch')).toBeInTheDocument();
    expect(screen.getByLabelText('Testzahlung')).toBeInTheDocument();
    const testRow = document.querySelector('[data-event="kw:sale:2101"]')!.closest('tr') as HTMLElement;
    expect(testRow.className).toContain('umsatz-row--ignored');
    const payoutRow = document.querySelector('[data-event="zf_po_1"]')!.closest('tr') as HTMLElement;
    expect(within(payoutRow).queryByRole('button', { name: /Ignorieren|Einbeziehen/ })).toBeNull();
  });

  it('ignores an event at once, asking no reason, and reads the review again (D203 point 5)', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage({ settlement_review: reviewRoute(), set_settlement_event_ignored: okBody({ inclusionId: 'stlinc_1', state: 'ignored' }) });
    const saleRow = await event('kw:sale:2001');
    await user.click(within(saleRow).getByRole('button', { name: 'Ignorieren' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    await waitFor(() => expect(calls.some((c) => c.action === 'set_settlement_event_ignored')).toBe(true));
    const sent = calls.find((c) => c.action === 'set_settlement_event_ignored')!.input;
    expect(sent).toMatchObject({ system: 'Kurswerk', processor: 'Zahlfix', eventId: 'kw:sale:2001', ignored: true });
    expect(sent).not.toHaveProperty('reason');
    await waitFor(() => expect(calls.filter((c) => c.action === 'settlement_review').length).toBe(2));
  });

  it('includes a test payment through not_test at once, with no reason', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage({ settlement_review: reviewRoute(), resolve_settlement_event: okBody({ resolutionId: 'stlres_1' }) });
    const testRow = await event('kw:sale:2101');
    await user.click(within(testRow).getByRole('button', { name: 'Einbeziehen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'resolve_settlement_event')).toBe(true));
    const sent = calls.find((c) => c.action === 'resolve_settlement_event')!.input;
    expect(sent).toMatchObject({ eventId: 'kw:sale:2101', resolution: 'not_test' });
    expect(sent).not.toHaveProperty('reason');
  });

  it('Buchen pulls the same range with the review digest, and says how many were booked', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage({ settlement_review: reviewRoute(), pull_settlement: okBody({ import: { booked: 1, refundOverCredit: [{ code: 'refund_over_credit', customerId: 'c-1', currency: 'CHF', refundMinor: 10810, creditMinor: 0, overMinor: 10810 }] } }) });
    await event('kw:sale:2001');
    const bar = screen.getByRole('button', { name: 'Buchen' }).parentElement as HTMLElement;
    expect(within(bar).getByText(/1 Verkauf: .*50\.00 Umsatz, .*4\.05 MWST/)).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText('1 gebucht')).toBeInTheDocument();
    expect(calls.find((c) => c.action === 'pull_settlement')!.input).toMatchObject({ from: '2026-07-01', to: '2026-09-30', expectReviewSha256: 'a'.repeat(64) });
    expect(screen.getByRole('alert', { name: 'CHF 108.10 zu viel' })).toBeInTheDocument();
  });

  it('the book bar counts, sums and names the same rows Buchen books, an event outside the period included (critic r1 F2)', async () => {
    const outside = row('kw:sale:3001', { day: '2026-10-02', outsidePeriod: true, amountMinor: 10810, netMinor: 10000, vatMinor: 810 });
    const review: Review = { ...REVIEW, rows: [...REVIEW.rows, outside], toBook: 2 };
    expect(toBookOf(review)).toEqual({ count: 2, netMinor: 15000, vatMinor: 1215, outside: 1, sales: true });
    renderPage({ settlement_review: reviewRoute(review) });
    await event('kw:sale:2001');
    const bar = screen.getByRole('button', { name: 'Buchen' }).parentElement as HTMLElement;
    expect(within(bar).getByText(/2 Verkäufe: .*150\.00 Umsatz, .*12\.15 MWST/)).toBeInTheDocument();
    expect(within(bar).getByText('davon 1 ausserhalb')).toBeInTheDocument();
    expect(within(bar).getByLabelText(/^davon 1 ausserhalb: Ausserhalb dieser Periode/)).toBeInTheDocument();
  });

  it('with nothing to book there is no Buchen at all, never a button that looks enabled and does nothing (D203 point 4)', async () => {
    renderPage({ settlement_review: reviewRoute({ ...REVIEW, toBook: 0 }) });
    await event('kw:sale:2001');
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
  });

  it('no source is a calm start: the two ways in are icons in the head, no card, no red, the figures still there (turnover-2)', async () => {
    const user = userEvent.setup();
    const none: Review = { ...REVIEW, mode: 'none', system: '', processor: '', rows: [], toBook: 0, reviewSha256: '' };
    const { calls } = renderPage({ settlement_review: reviewRoute(none) });
    expect(await screen.findByRole('button', { name: /^CHF.1.250\.00$/ })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Datei laden' })).toHaveLength(1);
    // What the book has from settlements stands in their card all the same.
    expect((await within(await card('abrechnungen')).findAllByRole('link')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Laden fehlgeschlagen')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    expect(calls.find((c) => c.action === 'turnover_chart_data')!.input).toMatchObject({ from: '2026-07-01', to: '2026-09-30' });
    await user.click(screen.getByRole('button', { name: 'Quelle verbinden' }));
    expect(at).toBe('/bank-accounts');
  });

  it('a configuration refusal (a missing token) is a calm line with the way there and keeps the figures; a transient one offers a retry', async () => {
    renderPage({ settlement_review: { status: 422, body: { ok: false, error: 'token_missing' } } });
    expect(await screen.findByText(/Der Token dieser Quelle fehlt/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Quelle verbinden' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
    expect(await screen.findByRole('button', { name: /^CHF.0\.00$/ })).toBeInTheDocument();
  });

  it('a transient refusal of the review (the feed unreachable) offers a retry', async () => {
    renderPage({ settlement_review: { status: 503, body: { ok: false, error: 'feed_unreachable' } } });
    expect(await screen.findByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  describe('turnover-1: the two rights, `read_books` for the figures and `post` for the events', () => {
    const PADLOCK = 'Dafür brauchst du das Recht «Bücher und Auswertungen lesen».';
    const holding = (...held: string[]) => ({ ...ALLOW_ALL, can: (c: string) => held.includes(c) }) as Capabilities;
    const denied: RestResponse = { status: 403, body: { ok: false, error: 'permission_denied' } };
    const READS = ['turnover_board_get', 'turnover_chart_data', 'turnover_entries', 'turnover_summary', 'settlement_periods'];

    it('both: the figures, the events, the file and the rules', async () => {
      renderPage({ settlement_review: reviewRoute() }, holding('read_books', 'post'));
      expect(await screen.findByRole('button', { name: /^CHF.1.250\.00$/ })).toBeInTheDocument();
      await event('kw:sale:2001');
      expect(screen.getByRole('tab', { name: 'Regeln' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Datei laden' })).toBeInTheDocument();
    });

    it('only read_books: the board in the company\'s unit and the settlements of the book; nothing that prepares a booking', async () => {
      const { calls } = renderPage({ settlement_review: denied, settlement_periods: okBody({ ...PERIODS, unit: 'month' }) }, holding('read_books'));
      // The period is the one around today in the company's own unit, which the review would have named.
      await waitFor(() => expect(calls.find((c) => c.action === 'turnover_chart_data')?.input.from).toMatch(/^\d{4}-\d{2}-01$/));
      expect(await screen.findAllByText('Auszahlungen')).not.toHaveLength(0);
      expect(screen.getByRole('radio', { name: 'Monat' })).toHaveAttribute('aria-checked', 'true');
      expect(calls.some((c) => c.action === 'settlement_review')).toBe(false);
      await card('abrechnungen');
      await waitFor(() => expect(calls.some((c) => c.action === 'turnover_entries')).toBe(true));
      for (const name of ['Datei laden', 'Quelle verbinden', 'Buchen']) expect(screen.queryByRole('button', { name })).toBeNull();
      expect(screen.queryByRole('tab')).toBeNull();
      expect(screen.queryByText('Zu buchen')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      // Their own arrangement is theirs all the same, without «Zu buchen» among the offers.
      await userEvent.click(screen.getByRole('button', { name: 'Neue Grafik' }));
      expect(await screen.findByRole('button', { name: 'Eigene Grafik' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Zu buchen' })).toBeNull();
    });

    it('a year is the business year of the book', async () => {
      const { calls } = renderPage({ settlement_review: denied, settlement_periods: okBody({ ...PERIODS, unit: 'year', yearStart: '09-01' }) }, holding('read_books'));
      await waitFor(() => expect(calls.filter((c) => c.action === 'turnover_chart_data').at(-1)?.input.from).toMatch(/^\d{4}-09-01$/));
      expect(screen.getByRole('radio', { name: 'Jahr' })).toHaveAttribute('aria-checked', 'true');
    });

    it('only post: the business year and the currency come from the review', async () => {
      const review = { ...REVIEW, currency: 'EUR', yearStart: '09-01', period: { from: '2025-09-01', to: '2026-08-31', unit: 'year' } };
      renderPage({ settlement_review: reviewRoute(review), ...Object.fromEntries(READS.map((v) => [v, denied])) }, holding('post'));
      await event('kw:sale:2001');
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Jahr' })).toHaveAttribute('aria-checked', 'true'));
      expect(document.body.textContent).toMatch(/EUR 50\.00/);
      expect(document.body.textContent).not.toMatch(/CHF/);
    });

    it('only post: the events, the file, Buchen and the rules, no figures and none asked of the engine', async () => {
      const { calls } = renderPage({ settlement_review: reviewRoute(), get_settlement_template: denied, get_settlement_source: denied, settings_list: denied, list_bank_standards: denied, ...Object.fromEntries(READS.map((v) => [v, denied])) }, holding('post'));
      await event('kw:sale:2001');
      expect(screen.queryByText(PADLOCK)).toBeNull();
      expect(screen.getByRole('button', { name: 'Datei laden' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Buchen' })).toBeEnabled();
      expect(screen.getByRole('radio', { name: 'Quartal' })).toHaveAttribute('aria-checked', 'true');
      expect(document.querySelectorAll('[data-chart]')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Neue Grafik' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await userEvent.click(screen.getByRole('tab', { name: 'Regeln' }));
      // A block the person may not read says so: no "Keine Quelle", no default shown as the book's setting.
      expect(await screen.findAllByText('Dafür fehlt dir das Recht')).toHaveLength(3);
      expect(screen.queryByText('Keine Quelle')).toBeNull();
      // What is left are the two ways on: to the sources and to the bank rules.
      expect([...document.querySelectorAll('.umsatz-rules a')].map((a) => a.getAttribute('href'))).toEqual(['/bank-accounts', '/bank']);
      expect(document.querySelector('.umsatz-rules [data-key^="source:"], .umsatz-rules [data-key^="settlement."], .umsatz-rules [data-key^="rule:"]')).toBeNull();
      expect(calls.filter((c) => READS.includes(c.action)).map((c) => c.action).filter((a) => a !== 'turnover_board_get')).toEqual([]);
    });

    it('only post, and nothing to review: it says so, and asks for no booking it may not read', async () => {
      const { calls } = renderPage({ settlement_review: reviewRoute({ ...REVIEW, rows: [], toBook: 0 }) }, holding('post'));
      expect(await screen.findByText('Keine Abrechnungen in dieser Periode')).toBeInTheDocument();
      expect(calls.some((c) => c.action === 'turnover_entries')).toBe(false);
    });

    it('only read_books on a link to the rules: the figures with their views, nobody is stuck', async () => {
      renderPage({ settlement_review: denied }, holding('read_books'), {}, '/umsatz?tab=regeln');
      expect(await screen.findByRole('button', { name: 'Neue Grafik' })).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: 'Nach Monat' })).toBeInTheDocument();
    });

    it('the engine refuses the review although the page thought it allowed: the page of who only reads, no error to retry', async () => {
      renderPage({ settlement_review: denied }, holding('read_books', 'post'));
      expect(await screen.findByRole('button', { name: 'Neue Grafik' })).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('tab')).toBeNull());
      for (const name of ['Datei laden', 'Erneut versuchen']) expect(screen.queryByRole('button', { name })).toBeNull();
      expect(screen.queryByText('Zu buchen')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('neither: the padlock, and nothing asked', () => {
      const { calls } = renderPage({ settlement_review: reviewRoute() }, holding());
      expect(screen.getByText(PADLOCK)).toBeInTheDocument();
      expect(calls).toHaveLength(0);
    });

    it('the engine refuses the board although the page thought it allowed: with post the events stay, without it the padlock', async () => {
      const first = renderPage({ settlement_review: reviewRoute(), turnover_board_get: denied });
      await event('kw:sale:2001');
      await waitFor(() => expect(first.container.querySelectorAll('[data-chart]')).toHaveLength(1));
      expect(within(first.container).queryByText(PADLOCK)).toBeNull();
      const second = renderPage({ turnover_board_get: denied }, holding('read_books'));
      expect(await within(second.container).findByText(PADLOCK)).toBeInTheDocument();
    });
  });

  it('turnover-1: a quarter with invoices and no settlement event is never called «leer»', () => {
    const t = (key: string) => key;
    const states = [{ from: '2026-07-01', to: '2026-09-30', state: 'empty' }, { from: '2026-04-01', to: '2026-06-30', state: 'booked' }];
    const options = periodOptions({ from: '2026-07-01', to: '2026-09-30', unit: 'quarter' }, states as never, t, 'de-CH', '01-01');
    expect(options.find((o) => o.value === '2026-07-01|2026-09-30')?.hint).toBeUndefined();
    expect(options.find((o) => o.value === '2026-04-01|2026-06-30')?.hint).toBe('umsatz.periodState.booked');
  });

  it('shows the empty period', async () => {
    renderPage({ settlement_review: reviewRoute({ ...REVIEW, rows: [], toBook: 0 }), turnover_entries: okBody({ measure: 'sales', rows: [], count: 0, totalMinor: 0, value: 0, limit: 200, offset: 0 }) });
    expect(await screen.findByText('Keine Abrechnungen in dieser Periode')).toBeInTheDocument();
  });

  it("books a file's reviewed period only: the events dated in the period, the rest of the file left for its own period", () => {
    const file = JSON.stringify({
      schema: 'till-settlement/v1',
      source: { system: 'Kurswerk', processor: 'Zahlfix' },
      events: [{ id: 'kw:sale:2001', day: '2026-07-14' }, { id: 'zf_po_1', day: '2026-09-30' }, { id: 'kw:sale:3001', day: '2026-10-01' }, { id: 'bad' }],
    });
    const part = reviewedPart(file, { from: '2026-07-01', to: '2026-09-30' }) as { events: { id: string }[]; schema: string };
    expect(part.schema).toBe('till-settlement/v1');
    expect(part.events.map((e) => e.id)).toEqual(['kw:sale:2001', 'zf_po_1']);
  });

  it('on review_stale it says so and reads the period again', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage({ settlement_review: reviewRoute(), pull_settlement: { status: 422, body: { ok: false, error: 'review_stale' } } });
    await event('kw:sale:2001');
    await user.click(screen.getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText(/Seit du geschaut hast, hat sich etwas geändert/)).toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c.action === 'settlement_review').length).toBe(2));
  });

  it('offers the periods around the one shown in the shared Select, the newest first, the one shown among them', () => {
    const options = periodOptions({ from: '2026-07-01', to: '2026-09-30', unit: 'quarter' }, [], (k) => k, 'de-CH', '01-01');
    expect(options).toHaveLength(13);
    expect(options[4]!.value).toBe('2026-07-01|2026-09-30');
    expect(options[5]!.value).toBe('2026-04-01|2026-06-30');
    expect(options[3]!.value).toBe('2026-10-01|2026-12-31');
    expect(options[12]!.value).toBe('2024-07-01|2024-09-30');
  });

  it('steps a period by its unit', () => {
    expect(shiftPeriod('2026-07-01', 'quarter', -1)).toEqual({ from: '2026-04-01', to: '2026-06-30' });
    expect(shiftPeriod('2026-12-01', 'month', 1)).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(shiftPeriod('2026-01-01', 'year', 1)).toEqual({ from: '2027-01-01', to: '2027-12-31' });
    // A year is the business year of the book, with its leap day; a quarter stays the calendar's.
    expect(shiftPeriod('2026-03-01', 'year', 1)).toEqual({ from: '2027-03-01', to: '2028-02-29' });
    // A year from 29.02. starts on 01.03. where there is none, as in the reports.
    expect(periodAround('2026-08-31', 'year', '02-29')).toEqual({ from: '2026-03-01', to: '2027-02-28' });
    expect(shiftPeriod('2027-03-01', 'year', 1, '02-29')).toEqual({ from: '2028-02-29', to: '2029-02-28' });
    expect(periodAround('2026-08-31', 'year', '09-01')).toEqual({ from: '2025-09-01', to: '2026-08-31' });
    expect(periodAround('2026-09-01', 'year', '09-01')).toEqual({ from: '2026-09-01', to: '2027-08-31' });
    expect(periodAround('2026-09-01', 'quarter', '09-01')).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(periodFromSearch('?from=2025-09-01&to=2026-08-31', '09-01')?.unit).toBe('year');
  });

  it('each period in the control carries its booking state', () => {
    const words: Record<string, string> = { 'umsatz.periodState.to_book': 'zu buchen', 'umsatz.periodState.booked': 'gebucht' };
    const options = periodOptions({ from: '2026-07-01', to: '2026-09-30', unit: 'quarter' }, PERIODS.periods as never, (k) => words[k] ?? k, 'de-CH', '01-01');
    expect(options[4]).toMatchObject({ label: 'Jul–Sep 2026', hint: 'zu buchen' });
    expect(options[5]!.hint).toBe('gebucht');
    expect(options[6]!.hint).toBeUndefined();
  });

  it('the unit switch reads the last month of the period shown', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage({ settlement_review: reviewRoute() });
    await event('kw:sale:2001');
    await user.click(screen.getByRole('radio', { name: 'Monat' }));
    const last = shiftPeriod('2026-08-01', 'month', 1);
    await waitFor(() => expect(calls.filter((c) => c.action === 'settlement_review').some((c) => c.input.from === last.from && c.input.to === last.to)).toBe(true));
    await waitFor(() => expect(calls.some((c) => c.action === 'settlement_periods' && c.input.unit === 'month')).toBe(true));
  });

  it('check (a): a payout gap shows its figure and, beside it, the producer\'s warnings; never ok', async () => {
    const gap: Review = {
      ...REVIEW,
      checks: {
        ...REVIEW.checks,
        payouts: { state: 'unknown', payouts: [{ eventId: 'zf_po_0', day: '2026-07-10', basis: 'refs', restMinor: 0, testRestMinor: 0, skippedRestMinor: 0, unexplainedMinor: null }, { eventId: 'zf_po_2', day: '2026-07-30', basis: 'partial', restMinor: null, testRestMinor: 0, skippedRestMinor: 0, unexplainedMinor: -726 }] },
      },
    };
    renderPage({ settlement_review: reviewRoute(gap) });
    await event('kw:sale:2001');
    expect(screen.getByLabelText(/^1 Auszahlung nicht prüfbar: Nicht prüfbar.*Auszahlung vom 30\.07\.2026: .*7\.26 nicht durch ihre Ereignisse erklärt\. Eine Zahlung ohne Datensatz \(erfunden\)\.$/)).toBeInTheDocument();
  });

  it('words what check (a) set apart (test payments, a reserve, the opening balance), never silently', async () => {
    const apart: Review = {
      ...REVIEW,
      checks: {
        ...REVIEW.checks,
        payouts: { state: 'ok', payouts: [{ eventId: 'zf_po_0', day: '2026-07-10', basis: 'refs', restMinor: 0, testRestMinor: 0, skippedRestMinor: 0, unexplainedMinor: null }, { eventId: 'zf_po_1', day: '2026-07-16', basis: 'refs', restMinor: 0, testRestMinor: 2162, skippedRestMinor: -500, openingRestMinor: 1081, unexplainedMinor: null }] },
      },
    };
    renderPage({ settlement_review: reviewRoute(apart) });
    await event('kw:sale:2001');
    const label = screen.getByLabelText(/^1 Auszahlung mit Hinweis: Jede Auszahlung ist durch die gebuchten Ereignisse erklärt\./).getAttribute('aria-label') ?? '';
    expect(label).toMatch(/21\.62 aus Testzahlungen/);
    expect(label).toMatch(/5\.00 bleiben auf dem Durchlaufkonto/);
    expect(label).toMatch(/10\.81 aus der Zeit vor dem Startdatum/);
  });

  it('shows an unreadable event as a refused row with its sentence on hover, without a toggle', async () => {
    renderPage({
      settlement_review: reviewRoute({
        ...REVIEW,
        rows: [
          row('kw:sale:2001'),
          row('kw:sale:2901', { status: 'refused', unreadable: true, code: 'duplicate_id', sentence: 'the id appears twice', toggleable: false, vatMinor: null, vatPostedMinor: 0, counterparty: { email: null, name: null, masked: false, document: null, chargeId: null } }),
        ],
      }),
    });
    await event('kw:sale:2001');
    const refusedRow = document.querySelector('[data-event="kw:sale:2901"]')!.closest('tr') as HTMLElement;
    expect(within(refusedRow).getByLabelText(/Diese ID steht zweimal/)).toBeInTheDocument();
    expect(within(refusedRow).queryByRole('button', { name: /Ignorieren|Einbeziehen/ })).toBeNull();
  });

  it('a booked row the producer restated or re-sent unreadable shows the warning glyph and its sentence', async () => {
    renderPage({
      settlement_review: reviewRoute({
        ...REVIEW,
        rows: [row('kw:sale:2001', { status: 'booked', code: 'event_amended', sentence: 'the producer restated a booked event', toggleable: false })],
      }),
    });
    await event('kw:sale:2001');
    expect(screen.getByLabelText(/der Absender meldet es neu: Schon mit anderen Zahlen gebucht/)).toBeInTheDocument();
  });

  it('a link to one source\'s rules (the Pendenz «Rest auf altem Durchlaufkonto») opens that source\'s booking template, whatever capitals the link uses', async () => {
    renderPage(
      {
        settlement_review: reviewRoute(),
        turnover_summary: okBody({ accounts: { revenue: '3xxx', outputVat: ['2200'], inputVat: ['1170'], clearing: ['1095'] } }),
        get_settlement_template: okBody({
          templates: [
            { system: 'Ladenwerk', processor: 'Zahlfix', template: { clearingAccountId: 'acc_1096', clearingAccountNumber: '1096', kinds: {} } },
            { system: 'Kurswerk', processor: 'Zahlfix', template: { clearingAccountId: 'acc_1095', clearingAccountNumber: '1095', kinds: { sale: { action: 'book', accountId: 'acc_31', taxCode: 'UST81' } } } },
          ],
        }),
        get_settlement_source: okBody({ sources: [] }),
        settings_list: okBody({ settings: SETTINGS, areas: [], unanswered: [] }),
        list_bank_standards: okBody({ standards: [] }),
        list_accounts: okBody({ accounts: [...listAccountsFixture.accounts, BOOK_OWN_CLEARING] }),
        vat_codes: okBody({ taxCodes: [{ code: 'UST81', kind: 'output', label: 'MWST 8.1 %', active: true }] }),
      },
      ALLOW_ALL,
      {},
      '/umsatz?tab=regeln&system=kurswerk&processor=zahlfix',
    );
    expect(await screen.findByRole('button', { name: 'Kurswerk · Zahlfix' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Ladenwerk · Zahlfix' })).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByRole('form', { name: /Kurswerk/ })).toBeInTheDocument();
  });

  it('the same link without the right to book: the template to read, with what is left and «Kein Recht zu buchen»', async () => {
    const { calls } = renderPage(
      {
        settlement_review: { status: 403, body: { ok: false, error: 'permission_denied' } },
        get_settlement_template: okBody({
          templates: [{ system: 'Kurswerk', processor: 'Zahlfix', template: { clearingAccountId: 'acc_1095', clearingAccountNumber: '1095', kinds: { sale: { action: 'book', accountId: 'acc_1095', taxCode: 'UST81' } } } }],
        }),
        list_accounts: okBody({ accounts: [...listAccountsFixture.accounts, BOOK_OWN_CLEARING] }),
        settlement_clearing_question: okBody({
          currency: 'CHF', asks: true, from: '2026-07-01', confirmed: false, closedPeriods: [], rules: [],
          then: [{ accountId: 'acc_old', accountNumber: '1094', from: null }, { accountId: 'acc_1095', accountNumber: '1095', from: '2026-07-01' }],
          left: [{ accountNumber: '1094', balanceMinor: 24500, why: null, transfer: { date: '2026-07-01', lines: [{ account: 'acc_1095', debit: 24500 }, { account: 'acc_old', credit: 24500 }] } }],
        }),
      },
      { ...ALLOW_ALL, can: (c: string) => c === 'read_books' },
      {},
      '/umsatz?tab=regeln&system=kurswerk&processor=zahlfix',
    );
    expect(await screen.findByText('Kurswerk · Zahlfix')).toBeInTheDocument();
    expect(await screen.findByText('Kein Recht zu buchen')).toBeInTheDocument();
    expect(screen.getByText(/245\.00 von .* auf 1095, 01\.07\.2026/)).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('UST81')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Übernehmen' })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(calls.some((c) => c.action === 'post_entry')).toBe(false);
  });

  it('[INVARIANT] one line for the last act: a setting changed after «Umbuchen» ends the way back of the booking', async () => {
    const user = userEvent.setup();
    const left = { accountNumber: '1094', balanceMinor: 24500, why: null, transfer: { date: '2026-07-01', lines: [{ account: 'acc_1095', debit: 24500 }, { account: 'acc_old', credit: 24500 }] } };
    let stands = true;
    const { calls } = renderPage(
      {
        settlement_review: reviewRoute(),
        get_settlement_template: okBody({ templates: [{ system: 'Kurswerk', processor: 'Zahlfix', template: { clearingAccountId: 'acc_1095', clearingAccountNumber: '1095', kinds: {} } }] }),
        get_settlement_source: okBody({ sources: [] }),
        settings_list: okBody({ settings: SETTINGS, areas: [], unanswered: [] }),
        list_bank_standards: okBody({ standards: [] }),
        list_accounts: okBody({ accounts: [...listAccountsFixture.accounts, BOOK_OWN_CLEARING] }),
        vat_codes: okBody({ taxCodes: [] }),
        settlement_clearing_question: () => okBody({ currency: 'CHF', asks: false, from: null, confirmed: true, closedPeriods: [], rules: [], then: [], left: stands ? [left] : [] }),
        post_entry: () => {
          stands = false;
          return okBody({ entryId: 'je_1' });
        },
        settings_set: okBody({ key: 'settlement.test_events', value: 'book' }),
      },
      ALLOW_ALL,
      {},
      '/umsatz?tab=regeln&system=kurswerk&processor=zahlfix',
    );
    await user.click(await screen.findByRole('button', { name: 'Umbuchen' }));
    expect(await screen.findByText(/^Umgebucht/)).toBeInTheDocument();
    await user.click(within(screen.getByRole('group', { name: 'Testzahlungen' })).getByRole('radio', { name: 'Buchen' }));
    expect(await screen.findByText(/^Gespeichert/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/^Umgebucht/)).toBeNull(), { timeout: 2000 });
    expect(screen.getAllByRole('button', { name: 'Rückgängig' })).toHaveLength(1);
    await user.keyboard('{Control>}z{/Control}');
    expect(calls.some((c) => c.action === 'reverse_entry')).toBe(false);
  });

  it('Regeln: the booking template per source (the A43 editor), the settings saved on change with no reason, the payout bank rules', async () => {
    const user = userEvent.setup();
    let kinds: unknown = { sale: { action: 'book', accountId: 'acc_31', taxCode: 'UST81' } };
    const { calls } = renderPage({
      settlement_review: reviewRoute(),
      turnover_summary: okBody({ accounts: { revenue: '3xxx', outputVat: ['2200'], inputVat: ['1170'], clearing: ['1095'] } }),
      get_settlement_template: () => okBody({ templates: [{ system: 'Kurswerk', processor: 'Zahlfix', template: { clearingAccountId: 'acc_1095', clearingAccountNumber: '1095', kinds } }] }),
      get_settlement_source: okBody({ sources: [] }),
      settings_list: okBody({ settings: SETTINGS, areas: [], unanswered: [] }),
      list_bank_standards: okBody({
        standards: [
          { id: 'std_1', label: 'Zahlfix Auszahlung', counterpartyLabel: 'ZAHLFIX', accountNumber: '1095', legs: [{ accountNumber: '1095' }] },
          { id: 'std_2', label: 'Miete', counterpartyLabel: 'Vermieter', accountNumber: '6000', legs: [{ accountNumber: '6000' }] },
        ],
      }),
      // The shipped chart, as the engine answers it, plus the clearing account a book adds itself (1095 is not in
      // the shipped KMU chart, so it cannot come from the recording).
      list_accounts: okBody({ accounts: [...listAccountsFixture.accounts, BOOK_OWN_CLEARING] }),
      vat_codes: okBody({ taxCodes: [{ code: 'UST81', kind: 'output', label: 'MWST 8.1 %', active: true }] }),
      settings_set: okBody({ key: 'settlement.test_events', value: 'book' }),
      settings_reset: okBody({ key: 'settlement.test_events', value: 'skip' }),
      set_settlement_template: (input: Record<string, unknown>) => {
        kinds = input['kinds'];
        return okBody({ templateId: 'stltpl_1', changed: true });
      },
    });
    await event('kw:sale:2001');
    await user.click(screen.getByRole('tab', { name: 'Regeln' }));
    // The controls of the figures stand with the figures: no period, no file, no view menu over the rules.
    expect(screen.queryByRole('radio', { name: 'Quartal' })?.closest('.surface-header') ?? null).toBeNull();
    expect(screen.queryByRole('button', { name: 'Datei laden' })).toBeNull();
    // A source is a closed row with its clearing account; it opens below itself.
    const source = await screen.findByRole('button', { name: 'Kurswerk · Zahlfix' });
    expect(source).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Durchlaufkonto 1095')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /Kurswerk/ })).toBeNull();
    await user.click(source);
    const form = await screen.findByRole('form', { name: /Kurswerk/ });
    expect(within(form).queryByRole('button', { name: 'Speichern' })).toBeNull();
    // Every pick is stored at once, with its Rückgängig.
    await user.click(await within(form).findByRole('combobox', { name: 'Rückerstattung: Buchung' }));
    await user.click(await screen.findByRole('option', { name: 'Überspringen' }));
    const stored = () => calls.filter((c) => c.action === 'set_settlement_template').map((c) => c.input['kinds'] as Record<string, unknown>);
    await waitFor(() => expect(stored()).toHaveLength(1));
    expect(stored()[0]).toMatchObject({ sale: { action: 'book', accountId: 'acc_31', taxCode: 'UST81' }, refund: { action: 'skip' } });
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(stored()).toHaveLength(2));
    expect(stored()[1]).not.toHaveProperty('refund');
    // A setting's change AND its Rückgängig make the page read its figures again.
    const reviews = () => calls.filter((c) => c.action === 'settlement_review').length;
    expect(await screen.findByText('Zahlfix Auszahlung')).toBeInTheDocument();
    expect(screen.queryByText('Miete')).toBeNull();
    expect(screen.getByRole('link', { name: 'Buchungsregeln der Bank' })).toHaveAttribute('href', '/bank');
    await user.click(within(screen.getByRole('group', { name: 'Testzahlungen' })).getByRole('radio', { name: 'Buchen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'settings_set')).toBe(true));
    const sent = calls.find((c) => c.action === 'settings_set')!.input;
    expect(sent).toMatchObject({ key: 'settlement.test_events', value: 'book' });
    expect(sent).not.toHaveProperty('reason');
    await screen.findByText('Gespeichert: Testzahlungen');
    const before = reviews();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'settings_reset')).toBe(true));
    await waitFor(() => expect(reviews()).toBeGreaterThan(before));
  });

  it('Regeln: the view everyone starts with is taken from one\'s own, kept in the list, and shown at once', async () => {
    const user = userEvent.setup();
    const drafted = boardRoutes().charts();
    let own = false;
    let start = { current: 'till', choices: [] as { id: string; at: string; by: string }[] };
    const { calls } = world({
      settlement_review: reviewRoute(),
      get_settlement_template: okBody({ templates: [] }),
      get_settlement_source: okBody({ sources: [] }),
      settings_list: okBody({ settings: [], areas: [], unanswered: [] }),
      list_bank_standards: okBody({ standards: [] }),
      turnover_board_get: () => okBody({ charts: drafted, starter: !own, start, marks: 0, proposals: [] }),
      turnover_start_set: () => {
        start = { current: 's1', choices: [{ id: 's1', at: '2026-12-22T10:05:00.000Z', by: 'studio' }] };
        return okBody({ changed: true, previous: 'till', start });
      },
    });
    const tab = (name: string) => user.click(screen.getByRole('tab', { name }));
    const list = () => screen.findByRole('combobox', { name: 'Startansicht für alle' });
    await card('umsatz');
    await tab('Regeln');
    expect(await list()).toHaveTextContent('Entwurf von TILL');
    await user.click(await list());
    expect(await screen.findByRole('option', { name: /^Meine jetzige Ansicht/ })).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    own = true;
    await tab('Zahlen');
    await tab('Regeln');
    await user.click(await list());
    const reads = calls.filter((c) => c.action === 'turnover_board_get').length;
    await user.click(await screen.findByRole('option', { name: 'Meine jetzige Ansicht' }));
    await waitFor(async () => expect(await list()).toHaveTextContent(`Vom ${startWords('2026-12-22T10:05:00.000Z')}`));
    expect(calls.find((c) => c.action === 'turnover_start_set')!.input).toMatchObject({ from: 'mine' });
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'turnover_start_set').at(-1)!.input).toMatchObject({ from: 'till' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'turnover_board_get').length).toBeGreaterThan(reads));
  });

  it('pure helpers: what Buchen books, a share in words, the sources, the payout rules', () => {
    expect(toBookOf(REVIEW)).toEqual({ count: 1, netMinor: 5000, vatMinor: 405, outside: 0, sales: true });
    expect(toBookOf(null)).toBeNull();
    expect([shareWords(1, 1000), shareWords(500, 1000), shareWords(-100, 1000), shareWords(5, 0)]).toEqual(['<1 %', '50 %', '-10 %', '']);
    // Of a period below zero: a share is value over total, whatever the signs.
    expect([shareWords(-9_000_000, -8_897_164), shareWords(32_842, -8_897_164), shareWords(50, -100), shareWords(-995, -1000)]).toEqual(['101 %', '0 %', '-50 %', '>99 %']);
    const delta = (total: number) => deltaWords((_key, v) => `${v?.sign}${v?.pct}`, { total, previousTotal: 1000, unit: 'money', currency: 'CHF', compare: { mode: 'previous_period' } } as unknown as ChartData);
    expect([delta(997), delta(1003), delta(1100), delta(900)]).toEqual(['0', '0', '+10', '-10']);
    // Against a period near zero, or on the other side of it, only what it was.
    const words = (total: number, previousTotal: number) => deltaWords((key) => key, { total, previousTotal, unit: 'money', currency: 'CHF', compare: { mode: 'previous_period' } } as unknown as ChartData);
    expect([words(10_000, 1000), words(10_001, 1000), words(-500, 1000), words(500, 0)].map((w) => w === 'umsatz.figures.delta')).toEqual([true, false, false, false]);
    expect(words(10_001, 1000)).toContain('10.00');
    expect(sourcesOf([{ system: 'Kurswerk', processor: 'Zahlfix' }], [{ system: 'kurswerk', processor: 'ZAHLFIX' }, { system: 'Laden', processor: 'Kasse' }])).toHaveLength(2);
    expect(payoutRulesOf([{ id: 'a', label: null, counterpartyLabel: null, legs: [{ accountNumber: '1095' }] }, { id: 'b', label: null, counterpartyLabel: null, legs: [{ accountNumber: '6000' }] }], ['1095']).map((r) => r.id)).toEqual(['a']);
  });

  it('a11y: the calm start has no axe violations', async () => {
    const none: Review = { ...REVIEW, mode: 'none', system: '', processor: '', rows: [], toBook: 0, reviewSha256: '' };
    const { container } = renderPage({ settlement_review: reviewRoute(none) });
    await screen.findByRole('button', { name: /^CHF.1.250\.00$/ });
    await within(await card('abrechnungen')).findAllByRole('link');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a11y: the populated surface has no axe violations', async () => {
    const { container } = renderPage({ settlement_review: reviewRoute() });
    await event('kw:sale:2001');
    // The figures and each period's state arrive after the review: left to land on their own they can commit during
    // `axe`, outside the act window. Wait for what each read paints.
    await screen.findByRole('button', { name: /^CHF.1.250\.00$/ });
    expect(await axe(container)).toHaveNoViolations();
  });
});

/** The card of a chart, by its id. */
const card = async (id: string): Promise<HTMLElement> => {
  await waitFor(() => expect(document.querySelector(`[data-chart="${id}"]`)).not.toBeNull());
  return document.querySelector(`[data-chart="${id}"]`) as HTMLElement;
};
const order = (): string[] => [...document.querySelectorAll('[data-card]')].map((n) => n.getAttribute('data-card')!);
const none: Review = { ...REVIEW, mode: 'none', system: '', processor: '', rows: [], toBook: 0, reviewSha256: '' };
const world = (more: Record<string, Route> = {}, over: Parameters<typeof boardRoutes>[0] = {}, prefs: Record<string, string> = {}, address?: string) => {
  const b = boardRoutes(over);
  return { board: b, ...renderPage({ ...b.routes, settlement_review: reviewRoute(none), ...more }, ALLOW_ALL, prefs, address) };
};

describe('Umsatz: the board (turnover-2)', () => {
  it('opens on the default board: the turnover beside the period before, the small figures, the lists, the settlements', async () => {
    world();
    const lead = await card('umsatz');
    expect(await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ })).toBeInTheDocument();
    expect(within(lead).getByRole('button', { name: /\+25 % gegenüber Vorperiode \(CHF.1.000\.00\)/ })).toBeInTheDocument();
    expect(order()).toEqual(['umsatz', 'mwst', 'vorsteuer', 'verkaeufe', 'auszahlungen', 'zubuchen', 'kunden', 'quellen', 'abrechnungen']);
    expect(within(await card('kunden')).getByText('Atelier Erfunden GmbH')).toBeInTheDocument();
    expect(within(await card('quellen')).getByText('kurswerk · zahlfix')).toBeInTheDocument();
    expect(document.querySelector('.umsatz-strip')).toHaveTextContent(/Verkäufe aus Abrechnungen\s*3/);
  });

  it('a month opens its bookings below the chart, each leading to its invoice or its entry, and they sum to it', async () => {
    const user = userEvent.setup();
    const { calls } = world();
    await user.click(await within(await card('umsatz')).findByRole('button', { name: /^August 2026, Umsatz: CHF.750\.00$/ }));
    const opened = (await screen.findByText('2 Buchungen')).closest('.umsatz-det') as HTMLElement;
    expect(await within(opened).findByRole('link', { name: /R-2026-0901/ })).toHaveAttribute('href', '/documents/doc_je_2');
    expect(within(opened).getByRole('link', { name: /je_3/ })).toHaveAttribute('href', '/journal?entry=je_3');
    // The amount stands once in the list's head; CHF stands in the column's.
    expect(opened.querySelector('.umsatz-det-head')).toHaveTextContent(/^August 2026750\.002 Buchungen/);
    expect(within(opened).getByRole('columnheader', { name: /Netto CHF/ })).toBeInTheDocument();
    expect(opened.querySelector('table')).not.toHaveTextContent(/CHF.\d/);
    expect(calls.find((c) => c.action === 'turnover_entries' && c.input.key !== undefined)!.input).toMatchObject({ workspaceId: 'ws_test', from: '2026-07-01', to: '2026-09-30', key: '2026-08', series: 'turnover', limit: 200, offset: 0 });
    await user.click(within(opened).getByRole('button', { name: /^Schliessen/ }));
    expect(screen.queryByText('2 Buchungen')).toBeNull();
  });

  it('the opened value and the period stand in the address, so the way back from a booking finds the same list open', async () => {
    const user = userEvent.setup();
    const first = world();
    await user.click(await within(await card('umsatz')).findByRole('button', { name: /^August 2026, Umsatz: CHF.750\.00$/ }));
    await screen.findByText('2 Buchungen');
    expect(query).toBe('?figure=umsatz&value=2026-08&series=turnover');
    first.unmount();
    world({}, {}, {}, '/umsatz?from=2026-07-01&to=2026-09-30&figure=umsatz&value=2026-08&series=turnover');
    await screen.findByText('2 Buchungen');
    await user.click(screen.getByRole('button', { name: /^Schliessen/ }));
    expect(query).toBe('?from=2026-07-01&to=2026-09-30');
    // The booking it opens carries the way back, whole address and name.
    await user.click(await within(await card('umsatz')).findByRole('button', { name: /^August 2026, Umsatz: CHF.750\.00$/ }));
    const list = query;
    await user.click(await screen.findByRole('link', { name: /R-2026-0901/ }));
    expect(at).toBe('/documents/doc_je_2');
    expect(from).toEqual({ from: { path: `/umsatz${list}`, label: 'Umsatz' } });
  });

  it('another period picked while a list is open goes into the address, and the list of the period before closes', async () => {
    const user = userEvent.setup();
    world({}, {}, {}, '/umsatz?from=2026-07-01&to=2026-09-30');
    await user.click(await within(await card('umsatz')).findByRole('button', { name: /^August 2026, Umsatz: CHF.750\.00$/ }));
    await screen.findByText('2 Buchungen');
    await user.click(screen.getByRole('radio', { name: 'Monat' }));
    await waitFor(() => expect(query).toBe('?from=2026-09-01&to=2026-09-30'));
    expect(screen.queryByText('2 Buchungen')).toBeNull();
  });

  it('a filter says in the head how many bookings are left and their own sum, never the whole', async () => {
    const user = userEvent.setup();
    world();
    await user.click(await within(await card('umsatz')).findByRole('button', { name: /^CHF.1.250\.00$/ }));
    const opened = (await screen.findByText('3 Buchungen')).closest('.umsatz-det') as HTMLElement;
    const head = () => opened.querySelector('.umsatz-det-head') as HTMLElement;
    const amounts = () => [...opened.querySelectorAll('tbody td.t-num')].map((c) => c.textContent);
    expect(amounts()).toHaveLength(3);
    await user.click(within(opened).getByRole('button', { name: 'Filter Netto CHF' }));
    await user.type(screen.getByRole('textbox', { name: 'Filter Netto CHF' }), '>400');
    await waitFor(() => expect(amounts().length).toBeLessThan(3));
    const left = amounts().reduce((s, a) => s + Number((a ?? '').replace("'", '')), 0);
    expect(left).toBe(1200);
    expect(head()).toHaveTextContent(`1'200.00${amounts().length} von 3`);
    // The way back stands beside that sum, never in a column of its own.
    expect(within(head()).getByRole('button', { name: 'Alle 1 Filter löschen' })).toBeInTheDocument();
    expect(head()).not.toHaveTextContent('250.00');
    // Escape closes the filter's popup alone, the next one the list.
    await user.keyboard('{Escape}');
    expect(document.querySelector('.umsatz-det')).not.toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelector('.umsatz-det')).toBeNull());
  });

  it('a filter ends with its list: the next value opens whole; one that leaves nothing keeps its way back', async () => {
    const user = userEvent.setup();
    world();
    const lead = await card('umsatz');
    await user.click(await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ }));
    await screen.findByText('3 Buchungen');
    await user.click(within(document.querySelector('.umsatz-det') as HTMLElement).getByRole('button', { name: 'Filter Netto CHF' }));
    await user.type(screen.getByRole('textbox', { name: 'Filter Netto CHF' }), '>99999');
    const head = () => document.querySelector('.umsatz-det-head') as HTMLElement;
    await waitFor(() => expect(head()).toHaveTextContent('0.000 von 3'));
    // The funnel and its field stand while nothing is left.
    expect(screen.getByRole('textbox', { name: 'Filter Netto CHF' })).toHaveValue('>99999');
    await user.keyboard('{Escape}{Escape}');
    await waitFor(() => expect(document.querySelector('.umsatz-det')).toBeNull());
    await user.click(within(lead).getByRole('button', { name: /^August 2026, Umsatz: CHF.750\.00$/ }));
    expect(await screen.findByText('2 Buchungen')).toBeInTheDocument();
    expect(head()).toHaveTextContent('750.00');
    await user.click(within(head()).getByRole('button', { name: /^Schliessen/ }));
    await user.click(within(lead).getByRole('button', { name: /^CHF.1.250\.00$/ }));
    expect(await screen.findByText('3 Buchungen')).toBeInTheDocument();
    expect(localStorage.getItem('till.head.umsatz.bookings')).toBeNull();
  });

  it('once everything is booked the list «Zu buchen» closes, and no Buchen stands over nothing', async () => {
    const user = userEvent.setup();
    let booked = false;
    world({
      settlement_review: (i, ...rest) => {
        const r = reviewRoute(booked ? { ...REVIEW, toBook: 0, rows: REVIEW.rows.map((x) => (x.status === 'to_book' ? { ...x, status: 'booked' as const } : x)) } : REVIEW);
        return typeof r === 'function' ? (r as (...a: unknown[]) => never)(i, ...rest) : r;
      },
      pull_settlement: () => {
        booked = true;
        return okBody({ import: { booked: 1 } });
      },
    });
    await event('kw:sale:2001');
    await user.click(screen.getByRole('button', { name: /^Zu buchen\s*1$/ }));
    await user.click(within(document.querySelector('.umsatz-det') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(document.querySelector('.umsatz-det')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
  });

  it('every value opens one list at a time: the total, the period before, a customer, a small figure', async () => {
    const user = userEvent.setup();
    const { calls } = world();
    const asked = () => calls.filter((c) => c.action === 'turnover_entries' && !['settled', 'paid'].includes((c.input.chart as { id?: string } | undefined)?.id ?? '')).at(-1)?.input;
    const lead = await card('umsatz');
    await user.click(await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ }));
    await waitFor(() => expect(asked()).toBeDefined());
    expect(asked()).not.toHaveProperty('key');
    expect(await screen.findByText('3 Buchungen')).toBeInTheDocument();
    await user.click(within(lead).getByRole('button', { name: /gegenüber Vorperiode/ }));
    await waitFor(() => expect(asked()).toMatchObject({ series: 'previous' }));
    await user.click(within(await card('kunden')).getByText('Atelier Erfunden GmbH'));
    await waitFor(() => expect(asked()).toMatchObject({ key: 'contact:c1' }));
    expect(screen.queryByText('3 Buchungen')).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Verkäufe aus Abrechnungen\s*3$/ }));
    await waitFor(() => expect((asked()!.chart as { measure: string }).measure).toBe('sales'));
    expect(document.querySelectorAll('.umsatz-det .umsatz-entries, .umsatz-in .umsatz-entries, .data-table-detail .umsatz-entries')).toHaveLength(1);
  });

  it('the editor changes the chart at once and stores it, and Rückgängig brings the chart before back', async () => {
    const user = userEvent.setup();
    const { calls, board } = world();
    const lead = await card('umsatz');
    await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ });
    await user.click(within(lead).getByRole('button', { name: /^Anpassen/ }));
    const editor = await screen.findByRole('dialog');
    await user.click(within(within(editor).getByRole('radiogroup', { name: 'Nach' })).getByRole('radio', { name: 'Konto' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'turnover_chart_update')?.input).toMatchObject({ chartId: 'umsatz', changes: { groupBy: 'account' } }));
    expect(within(lead).getByRole('heading', { name: 'Umsatz nach Konto' })).toBeInTheDocument();
    // Owner, 24.12.2026: a stored board says nothing; the way back stands in the menu of the gear.
    expect(document.querySelector('.wsp-toast')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(board.charts()[0]).toMatchObject({ groupBy: 'month', type: 'bar', compare: 'previous_period' }));
    expect(within(lead).getByRole('heading', { name: 'Umsatz pro Monat' })).toBeInTheDocument();
    // The whole board goes back, a card the page does not show included.
    const back = calls.find((c) => c.action === 'turnover_board_restore')!.input.charts as { id: string }[];
    expect(back.map((c) => c.id)).toEqual([...board.charts().map((c) => c.id), WAITING.id]);
  });

  it('a proposal of «Neue Grafik» joins the board, a card leaves it, and «Zurück auf Standard» stands the default again', async () => {
    const user = userEvent.setup();
    const { calls, board } = world();
    await within(await card('umsatz')).findByRole('button', { name: /^CHF.1.250\.00$/ });
    await user.click(screen.getByRole('button', { name: 'Neue Grafik' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Umsatz nach Konto' }));
    await waitFor(() => expect(board.charts()).toHaveLength(10));
    expect(board.charts().at(-1)).toMatchObject({ measure: 'turnover', groupBy: 'account', type: 'donut' });
    await user.keyboard('{Escape}');
    await user.click(within(await card('quellen')).getByRole('button', { name: /^Entfernen/ }));
    await waitFor(() => expect(board.charts().some((c) => c.id === 'quellen')).toBe(false));
    await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await user.click(await screen.findByRole('button', { name: 'Zurück auf Standard' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'turnover_board_reset')).toBe(true));
    await waitFor(() => expect(order()).toEqual(['umsatz', 'mwst', 'vorsteuer', 'verkaeufe', 'auszahlungen', 'zubuchen', 'kunden', 'quellen', 'abrechnungen']));
  });

  it('the grip moves a card with the arrow keys, the corner makes it narrower', async () => {
    const user = userEvent.setup();
    const { board } = world();
    const list = await card('kunden');
    await within(list).findByText('Atelier Erfunden GmbH');
    act(() => within(list).getByRole('button', { name: /verschieben$/ }).focus());
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(board.charts().map((c) => c.id).slice(-3)).toEqual(['quellen', 'kunden', 'abrechnungen']));
    const corner = within(await card('kunden')).getByRole('button', { name: /vergrössern oder verkleinern$/ });
    act(() => corner.focus());
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(board.charts().find((c) => c.id === 'kunden')!.w).toBe(9));
  });

  it('a card follows the pointer by its grip and stands where it was dropped; Escape puts it back', async () => {
    const { board, calls } = world();
    const list = await card('quellen');
    const spot = (el: Element, x: number, y: number, w: number, h: number) => Object.assign(el, { getBoundingClientRect: () => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y }) as DOMRect });
    document.querySelectorAll('[data-card]').forEach((el, i) => spot(el, 0, i * 100, 1000, 90));
    Object.defineProperty(document.querySelector('.umsatz-board')!, 'offsetWidth', { configurable: true, value: 1000 });
    const grip = within(list).getByRole('button', { name: /verschieben$/ });
    const at = order().indexOf('kunden') * 100;
    const carry = async (end: () => void) => {
      fireEvent.pointerDown(grip, { button: 0, clientX: 500, clientY: 750 });
      fireEvent.pointerMove(window, { clientX: 502, clientY: 751 });
      expect(document.querySelector('.is-dragging')).toBeNull();
      fireEvent.pointerMove(window, { clientX: 500, clientY: at + 10 });
      expect(document.querySelector('.is-dragging')).not.toBeNull();
      end();
      expect(document.querySelector('.is-dragging')).toBeNull();
    };
    const before = order();
    await carry(() => fireEvent.keyDown(window, { key: 'Escape' }));
    expect(order()).toEqual(before);
    expect(calls.some((c) => c.action === 'turnover_board_arrange')).toBe(false);
    await carry(() => fireEvent.pointerUp(window));
    await waitFor(() => expect(board.charts().map((c) => c.id).slice(-3)).toEqual(['quellen', 'kunden', 'abrechnungen']));
  });

  it('the corner pulled with the pointer takes the nearest named width at the release, and nothing on Escape', async () => {
    const { board, calls } = world();
    const list = await card('kunden');
    Object.defineProperty(document.querySelector('.umsatz-board')!, 'clientWidth', { configurable: true, value: 1200 });
    Object.defineProperty(list, 'offsetWidth', { configurable: true, value: 1200 });
    const corner = within(list).getByRole('button', { name: /vergrössern oder verkleinern$/ });
    const pull = () => {
      fireEvent.pointerDown(corner, { button: 0, clientX: 1200, clientY: 100 });
      fireEvent.pointerMove(window, { clientX: 640, clientY: 100 });
      expect(within(list).getByText('Halb')).toBeInTheDocument();
    };
    pull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(within(list).queryByText('Halb')).toBeNull();
    expect(calls.some((c) => c.action === 'turnover_board_arrange')).toBe(false);
    pull();
    fireEvent.pointerUp(window);
    await waitFor(() => expect(board.charts().find((c) => c.id === 'kunden')!.w).toBe(6));
  });

  it('a refused write says so and the stored board stands again', async () => {
    const user = userEvent.setup();
    world({ turnover_chart_remove: { status: 422, body: { ok: false, error: 'board_would_be_empty' } } });
    const list = await card('quellen');
    await user.click(within(list).getByRole('button', { name: /^Entfernen/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Eine Grafik bleibt stehen.');
    await waitFor(() => expect(order()).toContain('quellen'));
  });

  it('the views show the turnover by month, source, account and customer, and one of them can be kept', async () => {
    const user = userEvent.setup();
    const { board } = world();
    await within(await card('umsatz')).findByRole('button', { name: /^CHF.1.250\.00$/ });
    const go = (name: string) => user.click(within(screen.getByRole('radiogroup', { name: 'Ansicht' })).getByRole('radio', { name }));
    await go('Nach Monat');
    expect(await screen.findByRole('heading', { name: 'Monate' })).toBeInTheDocument();
    expect(within(await card('look-list')).getByText('September 2026')).toBeInTheDocument();
    await go('Nach Konto');
    await user.click(await screen.findByRole('button', { name: /3400 Dienstleistungserlöse/ }));
    expect(await screen.findByRole('link', { name: /je_1/ })).toBeInTheDocument();
    expect(screen.queryByText('1 Buchung')).toBeNull();
    await go('Nach Quelle');
    expect(await screen.findByRole('button', { name: /Übrige Buchungen/ })).toBeInTheDocument();
    await go('Nach Kunde');
    await user.click(within(await card('look-customer')).getByRole('button', { name: /^In «Meine Ansicht» aufnehmen/ }));
    await waitFor(() => expect(board.charts().at(-1)).toMatchObject({ groupBy: 'customer', type: 'bar', top: 10 }));
  });

  it('a figure says in words what it leaves out, once', async () => {
    const both = (s: string) => ({ en: s, 'de-CH': s });
    const nothing = { code: 'nothing_booked', dimension: 'source', key: 'settlement:nie:nie', label: both('nie · nie') };
    world({}, {
      charts: [
        { id: 'umsatz', measure: 'turnover', groupBy: 'month', type: 'bar', w: 12 },
        { id: 'leer', measure: 'turnover', groupBy: 'month', type: 'bar', w: 12, only: { source: ['settlement:nie:nie'] } },
        { id: 'auszahlungen', measure: 'payouts', groupBy: 'none', type: 'number', w: 3 },
      ],
      totals: { payouts: 0 },
      notes: {
        umsatz: [nothing, { code: 'also_called', key: 'payer:aro', label: both('Aro Quastix'), others: [{ key: 'payer:aro@erfunden.example', label: both('aro@erfunden.example') }] }, { code: 'also_called', key: 'payer:masked', label: both('Kunde verborgen'), others: [] }],
        leer: [nothing],
        auszahlungen: [{ code: 'clearing_shared', key: 's', label: both('kurswerk · zahlfix'), account: '1095', others: [{ key: 'l', label: both('ladenwerk · zahlfix') }] }, { code: 'clearing_moved', accounts: [{ number: '1000', amountMinor: 10486 }], confirm: [] }],
      },
    });
    const main = await card('umsatz');
    expect(await within(main).findByText('nie · nie: nichts gebucht')).toBeInTheDocument();
    expect(main).toHaveTextContent('Aro Quastix: auch als aro@erfunden.example gebucht');
    expect(main).toHaveTextContent('Kunde verborgen: auch unter anderer E-Mail gebucht');
    // An empty chart has said it already.
    expect(await within(await card('leer')).findByText('Keine Buchungen in diesem Zeitraum')).toBeInTheDocument();
    expect(await card('leer')).not.toHaveTextContent('nichts gebucht');
    const paid = await card('auszahlungen');
    expect(paid).toHaveTextContent('kurswerk · zahlfix: Auszahlungen nicht zuteilbar, Konto 1095 gehört auch zu ladenwerk · zahlfix');
    expect(paid).toHaveTextContent(/Nicht mitgezählt: CHF.104\.86 \(1000\)/);
  });

  it('a figure at zero opens nothing; «Kennzahlen mit 0» takes it off the page', async () => {
    const zero = { totals: { payouts: 0 } };
    const shown = world({}, zero);
    const figure = await screen.findByRole('button', { name: /^Auszahlungen\s*CHF.0\.00$/ });
    expect(figure).toHaveAttribute('aria-disabled', 'true');
    shown.unmount();
    world({}, zero, { 'turnover.empty_figures': 'hide' });
    expect(await screen.findByRole('button', { name: /^MWST aus Abrechnungen.*CHF/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Auszahlungen/ })).toBeNull());
    expect(screen.queryByRole('button', { name: /^Zu buchen/ })).toBeNull();
  });

  it('the period menu takes a range of its own, in Swiss dates', async () => {
    const user = userEvent.setup();
    const { calls } = world();
    await within(await card('umsatz')).findByRole('button', { name: /^CHF.1.250\.00$/ });
    await user.click(screen.getByRole('combobox', { name: 'Periode' }));
    await user.click(await screen.findByRole('option', { name: 'Eigener Zeitraum' }));
    const range = await screen.findByRole('dialog');
    const from = within(range).getByRole('textbox', { name: /Von/ });
    expect(from).toHaveValue('01.07.2026');
    await user.clear(from);
    await user.type(from, '10.08.2026{Tab}');
    await waitFor(() => expect(calls.some((c) => c.action === 'turnover_chart_data' && c.input.from === '2026-08-10' && c.input.to === '2026-09-30')).toBe(true));
    expect(query).toBe('?from=2026-08-10&to=2026-09-30');
  });

  it('«Zu buchen» opens the waiting events with Buchen beside them', async () => {
    const user = userEvent.setup();
    world({ settlement_review: reviewRoute() });
    await event('kw:sale:2001');
    await user.click(screen.getByRole('button', { name: /^Zu buchen\s*1$/ }));
    const panel = document.querySelector('.umsatz-det') as HTMLElement;
    expect(panel.querySelectorAll('tbody [data-event]')).toHaveLength(1);
    expect(within(panel).getByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    // One Buchen on the page, and no column that repeats the title.
    expect(screen.getAllByRole('button', { name: 'Buchen' })).toHaveLength(1);
    expect(within(panel).queryByRole('columnheader', { name: /Status/ })).toBeNull();
    await user.click(within(panel).getByRole('button', { name: /^Schliessen/ }));
    expect(await screen.findByRole('button', { name: 'Buchen' })).toBeInTheDocument();
  });

  it('a settlement row opens to how it is derived: every figure and id, a waived fee with its reason, the verdict', async () => {
    const user = userEvent.setup();
    world({ settlement_review: reviewRoute({ ...REVIEW, rows: [row('kw:sale:2001', { derivation: derivation() }), row('kw:sale:2002', { counterparty: { email: null, name: 'Bruno Beispiel', masked: false, document: null, chargeId: null }, derivation: derivation({ till: false, ok: false }) })] }) });
    const sale = await event('kw:sale:2001');
    await user.click(within(sale).getByRole('button', { name: /14\.07\.2026, Lena Beispiel/ }));
    const list = document.querySelector('.umsatz-derivation-list') as HTMLElement;
    expect(within(list).getByText(/KW-G-2001/)).toBeInTheDocument();
    expect(within(list).getByText(/9\.9 %, CHF.4\.95/)).toBeInTheDocument();
    expect(within(list).getByText('kw_bk_2001')).toBeInTheDocument();
    expect(within(list).getByText('Prüfung von TILL')).toBeInTheDocument();
    expect(screen.getByLabelText(/Herleitung geht nicht auf/)).toBeInTheDocument();
  });

  it('no provider for the period: the book\'s own sales, refunds and payouts stand in «Abrechnungen», newest first, read to the end on «Alle zeigen»', async () => {
    const user = userEvent.setup();
    const booking = (id: string, date: string, amountMinor: number, name: string | null, eventKind: string | null = 'sale', reversesEntryId: string | null = null) => ({ entryId: id, number: id, date, text: null, amountMinor, source: 'settlement:kurswerk:zahlfix', sourceKind: 'settlement', system: 'kurswerk', processor: 'zahlfix', customer: name === null ? null : { key: `payer:${id}`, name, email: null, masked: false }, eventKind, document: null, reversesEntryId });
    const sold = [
      booking('901', '2026-09-20', -10000, 'Bruno Beispiel', 'refund'),
      // A refund taken back is positive and still no sale; a fee on a revenue account is negative and still no refund.
      booking('902', '2026-09-19', 10000, 'Bruno Beispiel', 'refund', '901'),
      booking('903', '2026-09-18', -300, null, 'processing_fee'),
      ...Array.from({ length: 247 }, (_, i) => booking(String(900 - i), '2026-08-10', 5000, 'Lena Beispiel')),
    ];
    const paid = [booking('950', '2026-09-25', 40000, null, null)];
    const { calls } = world({
      turnover_entries: (i) => {
        const chart = i.chart as { measure: string };
        const rows = chart.measure === 'payouts' ? paid : sold;
        const offset = Number(i.offset ?? 0);
        return okBody({ measure: chart.measure, rows: rows.slice(offset, offset + 200), count: rows.length, totalMinor: 0, value: 0, limit: 200, offset });
      },
    });
    const its = await card('abrechnungen');
    await within(its).findAllByText('Bruno Beispiel');
    const lines = () => [...its.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');
    expect(lines()[0]).toMatch(/25\.09\.2026Auszahlungzahlfix950-400\.00/);
    expect(lines()[1]).toMatch(/20\.09\.2026RückerstattungBruno Beispiel901-100\.00/);
    expect(lines()[2]).toMatch(/19\.09\.2026StornoBruno Beispiel902100\.00/);
    expect(lines()[3]).toMatch(/18\.09\.2026Zahlungsgebührzahlfix903-3\.00/);
    expect(lines()[4]).toMatch(/VerkaufLena Beispiel/);
    expect(lines()).toHaveLength(8);
    expect(calls.filter((c) => c.action === 'turnover_entries').map((c) => (c.input.chart as { measure: string; only?: unknown }))).toMatchObject([{ measure: 'turnover', only: { source: ['settlement:kurswerk:zahlfix'] } }, { measure: 'payouts' }]);
    await user.click(within(its).getByRole('button', { name: 'Alle 251 zeigen' }));
    await waitFor(() => expect(lines()).toHaveLength(251));
    // Under a filter it says how many are left; cleared, the filter can be brought back.
    const button = (name: string) => within(its).getByRole('button', { name });
    const tool = (name: string) => within(its.querySelector('.umsatz-det-head') as HTMLElement).getByRole('button', { name });
    await user.click(button('Filter Wer'));
    await user.type(screen.getByRole('textbox', { name: 'Filter Wer' }), 'Bruno');
    await waitFor(() => expect(its.querySelector('.umsatz-det-head')).toHaveTextContent('2 von 251'));
    await user.click(tool('Alle 1 Filter löschen'));
    await waitFor(() => expect(lines()).toHaveLength(251));
    await user.click(tool('Filter zurückholen'));
    await waitFor(() => expect(lines()).toHaveLength(2));
    await user.click(tool('Alle 1 Filter löschen'));
    await waitFor(() => expect(lines()).toHaveLength(251));
    expect(new Set(lines()).size).toBe(251);
  });

  it('payouts TILL could not split into sales, refunds and fees are named on one calm line above the list', async () => {
    world({ turnover_summary: () => okBody({ bySource: [], payoutsNotRead: [{ entryId: 'je_1', date: '2026-09-25', reason: 'lines_not_the_plans', number: '2026-0950' }, { entryId: 'je_2', date: '2026-09-26', reason: 'event_unknown', number: null }] }) });
    const its = await card('abrechnungen');
    expect(await within(its).findByText('Auszahlungen nicht aufgeteilt, als Ganzes gezählt: 2026-0950, 26.09.2026')).toBeInTheDocument();
  });

  it('with every payout split, no such line stands', async () => {
    world();
    const its = await card('abrechnungen');
    await within(its).findByRole('table');
    expect(within(its).queryByText(/nicht aufgeteilt/)).toBeNull();
  });

  it('the explanation of the MWST figure is in the currency of the book', () => {
    const vat = { output: { amountMinor: 8100, formLines: ['303'] }, input: { amountMinor: 810, formLines: ['405'] } };
    const words = hintOf((k, vars) => `${k} ${JSON.stringify(vars)}`, { id: 'v', measure: 'output_vat' } as never, { currency: 'EUR', vat } as never);
    expect(words).toMatch(/EUR/);
    expect(words).not.toMatch(/CHF/);
  });

  it('a booking behind which no invoice and no sale stands says the account that makes it turnover', async () => {
    const user = userEvent.setup();
    const rate = { entryId: 'e1', number: '215', date: '2026-08-11', text: 'Zahlung Eingang', amountMinor: -14400, source: 'invoices', sourceKind: 'invoices', system: null, processor: null, eventKind: null, customer: { key: 'contact:c1', name: 'Schreinerei Beispielberg', email: null, masked: false }, document: null, reversesEntryId: null, accounts: [{ number: '3806', name: 'Kursdifferenzen auf Forderungen' }] };
    const sale = { ...rate, entryId: 'e2', number: '216', text: 'Rechnung R-2026-0042', amountMinor: 100000, document: { id: 'd1', type: 'invoice', number: 'R-2026-0042' }, accounts: [{ number: '3200', name: 'Handelserlöse' }] };
    // The book is kept in EUR: the head of its column says so.
    world({ settlement_periods: okBody({ ...PERIODS, currency: 'EUR' }), turnover_entries: (i) => okBody({ measure: 'turnover', rows: [rate, sale], count: 2, totalMinor: 85600, value: 85600, limit: 200, offset: Number(i.offset ?? 0) }) });
    const lead = await card('umsatz');
    await user.click(await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ }));
    const row = (await screen.findByText('Kursdifferenzen auf Forderungen')).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('-144.00');
    expect(screen.queryByText('Handelserlöse')).toBeNull();
    expect((row.closest('table') as HTMLElement).textContent).toContain('Netto EUR');
  });

  it('a11y: the open editor and the open bookings have no axe violations', async () => {
    const user = userEvent.setup();
    world();
    const lead = await card('umsatz');
    await user.click(await within(lead).findByRole('button', { name: /^CHF.1.250\.00$/ }));
    await screen.findByText('3 Buchungen');
    expect(await axe(document.body)).toHaveNoViolations();
    await user.click(within(lead).getByRole('button', { name: /^Anpassen/ }));
    await screen.findByRole('dialog');
    expect(await axe(document.body)).toHaveNoViolations();
  });
});

describe('Umsatz: the period from the URL (the MWST feed chip lands with its quarter)', () => {
  it('reads ?from=&to= as a quarter when it is one, a custom range otherwise, and ignores anything else', () => {
    expect(periodFromSearch('?from=2026-04-01&to=2026-06-30', '01-01')).toEqual({ from: '2026-04-01', to: '2026-06-30', unit: 'quarter' });
    expect(periodFromSearch('?from=2026-01-01&to=2026-06-30', '01-01')).toEqual({ from: '2026-01-01', to: '2026-06-30', unit: 'custom' });
    expect(periodFromSearch('?from=2026-06-30&to=2026-04-01', '01-01')).toBeNull();
    expect(periodFromSearch('?tab=regeln', '01-01')).toBeNull();
    // A day that does not exist, or more days than one read answers for, is no period.
    expect(periodFromSearch('?from=2026-02-31&to=2026-03-31', '01-01')).toBeNull();
    expect(periodFromSearch('?from=2020-01-01&to=2026-12-31', '01-01')).toBeNull();
  });
});
