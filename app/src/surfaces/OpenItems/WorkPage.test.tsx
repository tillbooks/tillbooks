/**
 * The three views of Offene Posten (US-A16.21) over a recording of the engine (`list-open-items.worklist.fixture.json`,
 * pinned value for value by `test/debtors/studio-open-items-fixture.test.mjs`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { WorkspaceProvider } from '../../app/workspace';
import OpenItems from './index';
import { amountText } from './paySelection';
import work from './list-open-items.worklist.fixture.json';
import file from './customer-balance.file.fixture.json';

const TODAY = '2026-07-19';
vi.mock('../../lib/bookDay', async (original) => ({ ...(await original<Record<string, unknown>>()), bookToday: () => TODAY }));

const group = (step: string) => work.worklist.find((g) => g.step === step)!;

const page = (client: TillClient, store: PrefsStore, route: string) => (
  <TillClientProvider client={client}>
    <I18nProvider>
      <WorkspaceProvider initialId="ws">
        <PrefsProvider store={store}>
          <MemoryRouter initialEntries={[route]}>
            <OpenItems />
          </MemoryRouter>
        </PrefsProvider>
      </WorkspaceProvider>
    </I18nProvider>
  </TillClientProvider>
);

function show(layout: string, { route = '/open-items', body = work as Record<string, unknown>, ahead = [] as Record<string, unknown>[] } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('open_items.page_layout', layout);
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'list_open_items') return { status: 200, body: { ...body, ok: true } as RestResponse['body'] };
    if (action === 'list_payments') return { status: 200, body: { ok: true, payments: ahead } };
    if (action === 'customer_balance') return { status: 200, body: { ...file, ok: true } as unknown as RestResponse['body'] };
    if (action === 'open_items_followup') return { status: 200, body: { ok: true, followUp: { taskId: 'task_1', note: input.note ?? null, followUpOn: input.followUpOn ?? '2026-07-20' }, previous: { note: file.followUp.note, followUpOn: file.followUp.followUpOn } } };
    if (action === 'suggest_payment_matches') return { status: 200, body: { ok: true, settlement: { allocations: [], dueMinor: 0, onAccountMinor: 0, restMinor: 0, rest: 'open', restOptions: [] } } };
    return { status: 422, body: { ok: false, error: 'not_found' } };
  });
  const view = render(page(client, store, route));
  return { ...view, calls, store };
}

const rowOf = (words: string) => screen.getAllByRole('row').find((r) => r.textContent!.includes(words))!;

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('which view', () => {
  it('is the Zeitachse where nobody chose, and asks for what it draws', async () => {
    const { container, calls } = show('timeline');
    await screen.findByRole('group', { name: 'Erwartet' });
    expect(calls.find((c) => c.action === 'list_open_items')!.input).toMatchObject({ worklist: true, expectedPay: true });
    expect(await axe(container)).toHaveNoViolations();
  });

  it('waits for the preferences, so no view flashes, and a later read of them never takes the page away', async () => {
    const answers: (() => void)[] = [];
    const client = new TillClient((action) =>
      action === 'list_open_items'
        ? Promise.resolve({ status: 200, body: { ...work, ok: true } as unknown as RestResponse['body'] })
        : new Promise((done) => answers.push(() => done({ status: 422, body: { ok: false, error: 'not_found' } }))),
    );
    const store = new PrefsStore(client, 'ws', { useCache: false });
    render(page(client, store, '/open-items'));
    await waitFor(() => expect(answers.length).toBeGreaterThan(0));
    expect(screen.queryByRole('group', { name: 'Erwartet' })).toBeNull();
    answers.splice(0).forEach((answer) => answer());
    expect(await screen.findByRole('group', { name: 'Erwartet' })).toBeInTheDocument();
    let again: Promise<unknown> = Promise.resolve();
    act(() => void (again = store.load()));
    expect(screen.getByRole('group', { name: 'Erwartet' })).toBeInTheDocument();
    await act(async () => {
      answers.splice(0).forEach((answer) => answer());
      await again;
    });
  });

  it('changes in the page\'s own gear, at once and as the person\'s own choice', async () => {
    const { store } = show('timeline');
    await screen.findByRole('group', { name: 'Erwartet' });
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const layout = screen.getByRole('radiogroup', { name: 'Layout' });
    await userEvent.click(within(layout).getByRole('radio', { name: 'Arbeitsliste' }));
    expect(await screen.findByRole('button', { name: /^Mahnlauf bereit/ })).toBeInTheDocument();
    expect(store.value('open_items.page_layout')).toBe('worklist');
    expect(screen.getByRole('radiogroup', { name: 'Layout' })).toBeInTheDocument();
  });

  it('a link that names a list opens the OP-Liste, whatever is chosen', async () => {
    show('account', { route: '/open-items?by=document' });
    expect(await screen.findByRole('tab', { name: 'Nach Beleg' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('the column «Stand» of the customer list', () => {
  const body = {
    ...work,
    standing: [
      { customerId: 'contact_1', state: 'paused', blockedAt: null, pausedTo: '2026-08-31', activeUntil: null, creditLimitMinor: 100, overLimit: true, paidBy: null },
      { customerId: 'contact_2', state: 'active', blockedAt: null, pausedTo: null, activeUntil: null, creditLimitMinor: 100, overLimit: null, paidBy: null },
      ...work.standing,
    ],
  };
  it('says what stands about a customer beside the name, in the picked order, and nothing about the rest', async () => {
    const { container, calls } = show('worklist', { body });
    await screen.findByRole('button', { name: /^Mahnlauf bereit/ });
    expect(calls.find((c) => c.action === 'list_open_items')!.input).toMatchObject({ standing: true });
    const marks = (name: string) => [...rowOf(name).querySelectorAll('.oi-mark')].map((m) => m.textContent);
    expect(marks('Muster AG').slice(0, 2)).toEqual(['keine Aufträge bis 31.08.2026', 'über Limite']);
    expect(rowOf('Muster AG').querySelector('.oi-mark--warn')).toHaveTextContent('über Limite');
    // A limit the engine could not judge is no mark.
    expect(marks('Beispiel GmbH')).not.toContain('über Limite');
    expect(marks('Muster Holzbau AG')).toContain('gesperrt');
    expect(marks('Genossenschaft Musterhof')).toContain('zahlt Beispiel GmbH');
    expect(marks('Beispiel Gartenbau')).toEqual(['Guthaben 250.00']);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the Zeitachse', () => {
  it('a week narrows the list to its invoices, and its chip takes that away', async () => {
    show('timeline');
    const weeks = await screen.findByRole('group', { name: 'Erwartet' });
    const all = document.querySelectorAll('.data-table-row').length;
    await userEvent.click(within(weeks).getAllByRole('button')[2]!); // KW 30, the week after the unforeseeable and this one
    expect(document.querySelectorAll('.data-table-row')).toHaveLength(1);
    expect(rowOf('R-2026-0002')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung erwartet KW 30' }));
    expect(document.querySelectorAll('.data-table-row')).toHaveLength(all);
  });

  it('a row opens to the payment of that one invoice', async () => {
    show('timeline');
    await screen.findByRole('group', { name: 'Erwartet' });
    await userEvent.click(rowOf('R-2026-0009'));
    const form = await screen.findByRole('form', { name: 'Zahlung buchen' });
    const claim = group('reminded').customers[0]!.claims[0]!;
    expect(within(form).getByRole('textbox', { name: 'Betrag CHF' })).toHaveValue(amountText(claim.dueMinor));
    expect(screen.queryByRole('checkbox', { name: /bezahlen$/ })).toBeNull();
  });
});

describe('what the figure in the head holds', () => {
  const sums = () => [...document.querySelectorAll('.data-table tbody tr')].filter((r) => r.querySelector('.fold-step') !== null).map((r) => Number([...r.children].map((c) => c.textContent!.trim()).filter((x) => /^-?[\d']+\.\d\d$/.test(x))[0]!.replaceAll("'", '').replace('.', '')));
  const head = () => Number(/([\d']+\.\d\d)/.exec(document.querySelector('.oi-open-chip')!.textContent!)![1]!.replaceAll("'", '').replace('.', ''));

  it('a customer with only a credit stands last in the Zeitachse, and the groups add up to the head', async () => {
    show('timeline');
    await screen.findByRole('group', { name: 'Erwartet' });
    const waiting = group('credit').customers[0]!;
    const heads = [...document.querySelectorAll('.fold-step-toggle')].map((h) => h.textContent);
    expect(rowOf(waiting.customerName!)).toHaveTextContent('Zahlung');
    expect(heads.at(-1)).toBe('Guthaben\u00a01');
    const credit = amountText(-waiting.claims.reduce((n, c) => n + c.baseDueMinor, 0));
    expect(rowOf(waiting.customerName!)).toHaveTextContent(`Guthaben ${credit}`);
    expect(sums().reduce((a, b) => a + b, 0)).toBe(head());
    await userEvent.hover(document.querySelector('.oi-open-chip')!);
    expect(await screen.findByText(/Rechnungen.*Guthaben [\d'.]+ nicht abgezogen/)).toBeInTheDocument();
  });

  it('a week shows its invoices alone, without the credits', async () => {
    show('timeline');
    const weeks = await screen.findByRole('group', { name: 'Erwartet' });
    await userEvent.click(within(weeks).getAllByRole('button')[2]!);
    expect([...document.querySelectorAll('.fold-step-toggle')].map((h) => h.textContent)).not.toContain('Guthaben\u00a01');
  });

  it('an invoice paid with a day ahead says so in every view and is not offered', async () => {
    const claim = group('reminded').customers[0]!.claims[0]!;
    const ahead = [{ id: 'pay_9', date: '2026-07-24', status: 'posted', allocations: [{ targetKind: 'document', targetId: claim.documentId, amountMinor: claim.dueMinor, skontoMinor: 0, skontoVatMinor: 0, writeoffMinor: 0, feeMinor: 0 }] }];
    // The engine counts it already: nothing is left to pay on it.
    const body = { ...work, items: work.items.map((i) => (i.documentId === claim.documentId ? { ...i, payableMinor: 0 } : i)) } as Record<string, unknown>;
    const { calls } = show('timeline', { ahead, body });
    await screen.findByRole('group', { name: 'Erwartet' });
    expect(calls.find((c) => c.action === 'list_payments')!.input).toMatchObject({ direction: 'incoming', status: 'posted', from: '2026-07-20' });
    await waitFor(() => expect(rowOf(claim.number!)).toHaveTextContent('bezahlt am 24.07.'));
    await userEvent.click(rowOf(claim.number!));
    expect(await screen.findByRole('link', { name: 'bezahlt am 24.07.' })).toHaveAttribute('href', '/payments?payment=pay_9');
    expect(screen.queryByRole('form', { name: 'Zahlung buchen' })).toBeNull();
    cleanup();
    show('worklist', { ahead, body });
    await screen.findByRole('button', { name: /^Mahnlauf bereit/ });
    await waitFor(() => expect(rowOf('Muster Holzbau AG')).toHaveTextContent('bezahlt am 24.07.'));
  });
});

describe('the Arbeitsliste', () => {
  it('is the engine\'s groups in its order, each with its sum; what is not due stays closed', async () => {
    const { container } = show('worklist');
    await screen.findByRole('button', { name: /^Mahnlauf bereit/ });
    const heads = [...container.querySelectorAll('.fold-step-toggle')].map((h) => h.textContent);
    expect(heads).toEqual(['Mahnlauf bereit\u00a02', 'Gemahnt, noch offen\u00a01', 'Überfällig, nicht gemahnt\u00a01', 'Guthaben zuweisen\u00a01', 'Nichts fällig\u00a01']);
    expect(screen.getByRole('link', { name: 'Prüfen' })).toHaveAttribute('href', `/dunning?runId=${group('run').runId}`);
    expect(rowOf('Muster Holzbau AG')).toHaveTextContent('Stufe 1 am 05.06.');
    expect(rowOf('Beispiel GmbH')).toHaveTextContent('Stufe 2 bereit');
    expect(screen.queryByText('Praxis Beispiel')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Nichts fällig/ }));
    expect(screen.getByText('Praxis Beispiel')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a customer opens with every invoice, and the search finds them by a number', async () => {
    show('worklist');
    await screen.findByRole('button', { name: /^Mahnlauf bereit/ });
    await userEvent.click(rowOf('Beispiel GmbH'));
    expect(await screen.findAllByRole('form', { name: 'Zahlung buchen' })).toHaveLength(1);
    for (const claim of group('run').customers.find((c) => c.customerName === 'Beispiel GmbH')!.claims) expect(screen.getByRole('checkbox', { name: `${claim.number} bezahlen` })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), '0009');
    await waitFor(() => expect(screen.queryByText('Beispiel GmbH')).toBeNull());
    expect(screen.getByText('Muster Holzbau AG')).toBeInTheDocument();
  });
});

describe('the Kundenakte', () => {
  it('opens on the longest overdue with their history, and steps to the next', async () => {
    const { container, calls } = show('account');
    const first = await screen.findByRole('region', { name: 'Muster AG' });
    expect(calls.find((c) => c.action === 'customer_balance')!.input).toMatchObject({ history: true });
    expect(await within(first).findByText('Mahnung Stufe 1')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole('button', { name: 'Nächster Kunde' }));
    expect(await screen.findByRole('region', { name: 'Beispiel GmbH' })).toBeInTheDocument();
  });

  it('in a small window stands alone: the list, then the file with a way back', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(max-width: 1399px)' || q === '(max-width: 1099px)', media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      show('account');
      await waitFor(() => expect(screen.getByText('Muster AG')).toBeInTheDocument());
      expect(screen.queryByRole('region', { name: 'Muster AG' })).toBeNull();
      await userEvent.click(rowOf('Muster AG'));
      expect(await screen.findByRole('region', { name: 'Muster AG' })).toBeInTheDocument();
      expect(screen.queryByText('Beispiel GmbH')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Zur Liste' }));
      expect(await screen.findByText('Beispiel GmbH')).toBeInTheDocument();
    } finally {
      window.matchMedia = real;
    }
  });

  it.each([[1200, ['Rechnung', 'Kunde', 'Fällig', 'Tage', 'Zahlung erwartet', 'Offen']], [1000, ['Rechnung', 'Kunde', 'Tage', 'Offen']], [800, ['Kunde', 'Tage', 'Offen']]] as const)('at %i px the amount always stands in the Zeitachse', async (width, heads) => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: width <= Number(/max-width: (\d+)px/.exec(q)?.[1] ?? 0), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      show('timeline');
      const table = await screen.findByRole('table');
      const names = within(table).getAllByRole('columnheader').map((h) => h.textContent ?? '');
      expect(['Rechnung', 'Kunde', 'Fällig', 'Tage', 'Zahlung erwartet', 'Offen'].filter((n) => names.some((h) => h.startsWith(n)))).toEqual(heads);
    } finally {
      window.matchMedia = real;
    }
  });

  it('stays on the customer when a payment without an answer is found after the page was loaded again', async () => {
    window.localStorage.setItem('till-pay-intent:ws', JSON.stringify([{ key: 'k-old', documentIds: ['doc_2'], pending: true }]));
    show('account', { ahead: [{ id: 'p9', amountMinor: 10000, currency: 'CHF', status: 'posted' }] });
    expect(await screen.findByText(/Die Antwort blieb aus, die Zahlung ist aber gebucht: CHF 100.00/)).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.getByRole('region', { name: 'Muster AG' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Beispiel GmbH' })).toBeNull();
  });

  it('ticks nothing for the next customer, also with one invoice, so a press that follows does nothing', async () => {
    const { calls } = show('account');
    await screen.findByRole('region', { name: 'Muster AG' });
    for (let i = 0; i < 5; i += 1) {
      for (const box of screen.queryAllByRole('checkbox', { name: /bezahlen$/ })) expect(box).not.toBeChecked();
      for (const field of screen.queryAllByRole('textbox', { name: /^Betrag/ })) expect(field).toHaveValue('');
      await userEvent.click(screen.getByRole('button', { name: 'Nächster Kunde' }));
    }
    expect(calls.some((c) => c.action === 'record_payment')).toBe(false);
  });

  it('stores the note when it is left, once, and offers the way back', async () => {
    const { calls } = show('account');
    const note = await screen.findByRole('textbox', { name: 'Notiz' });
    await waitFor(() => expect(note).toHaveValue('Ruft am Montag zurück'));
    await userEvent.clear(note);
    await userEvent.type(note, 'Zahlt am Freitag');
    expect(calls.some((c) => c.action === 'open_items_followup')).toBe(false);
    await userEvent.tab();
    await waitFor(() => expect(calls.filter((c) => c.action === 'open_items_followup')).toHaveLength(1));
    expect(calls.find((c) => c.action === 'open_items_followup')!.input).toMatchObject({ note: 'Zahlt am Freitag', idempotencyKey: expect.any(String) });
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'open_items_followup')).toHaveLength(2));
    expect(calls.filter((c) => c.action === 'open_items_followup')[1]!.input).toMatchObject({ note: 'Ruft am Montag zurück', followUpOn: '2026-07-20' });
  });
});

it('nothing open says so', async () => {
  show('worklist', { body: { ...work, items: [], worklist: [], baseTotalOpenMinor: 0, customers: [], currencies: [], buckets: [] } });
  expect(await screen.findByText('Alles erledigt.')).toBeInTheDocument();
});
