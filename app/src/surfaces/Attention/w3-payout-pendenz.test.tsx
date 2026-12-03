/**
 * D216 W3 on Pendenzen (money path, critic before landing): the queue `settlement_payout_open` holds a payout of
 * 0.00 and a source's open events no bank line will carry. Each row shows what its Buchen posts, read-only, and
 * Buchen is the item's own `book_settlement_payout` option sent EXACTLY as the engine gives it (`payoutEventId` or
 * `throughDay`, the plan digest, the key); the Umsatz link stays.
 *
 * SYNTHETIC BY CONSTRUCTION: invented processor, events, ids and figures; the accounts are the pinned recording.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { Attention } from './index';
import { groupedOf } from './testing';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/** Where a row's click led (any route but Pendenzen). */
function Landed() {
  const { pathname, search } = useLocation();
  return <p data-testid="landed">{`${pathname}${search}`}</p>;
}

function renderHub(canned: Canned, seed: Record<string, string> | null = null) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const tree: ReactNode = (
    <MemoryRouter initialEntries={['/attention']}>
      <Routes>
        <Route path="/attention" element={<Attention />} />
        <Route path="*" element={<Landed />} />
      </Routes>
    </MemoryRouter>
  );
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">{seed === null ? tree : <PrefsProvider store={prefsStore(seed)}>{tree}</PrefsProvider>}</WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });


const acc = (number: string): string => {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`no account ${number}`);
  return row.id;
};
const PLAN_A = 'a'.repeat(64);
const PLAN_B = 'b'.repeat(64);
const ZERO_INPUT = { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_0', planSha256: PLAN_A, idempotencyKey: 'attention:book-payout:ws_test:zahlhaus:zahlhaus:po_ev_0:aaaaaaaaaaaaaaaa' };
const OPEN_INPUT = { system: 'zahlhaus', processor: 'zahlhaus', throughDay: '2026-11-10', planSha256: PLAN_B, idempotencyKey: 'attention:book-open:ws_test:zahlhaus:zahlhaus:2026-11-10:bbbbbbbbbbbbbbbb' };
const umsatz = { route: '/umsatz', params: { system: 'zahlhaus', processor: 'zahlhaus' } };
function payoutItem(entityId: string, titleKey: string, titleParams: Record<string, unknown>, input: Record<string, unknown>) {
  return {
    queueId: 'settlement_payout_open',
    entityKind: 'settlement_payout',
    entityId,
    titleKey,
    titleParams,
    amountMinor: 4_200,
    currency: 'CHF',
    since: '2026-11-02',
    urgency: 'open',
    deepLink: umsatz,
    decisionOptions: [
      { id: 'book', verb: 'book_settlement_payout', labelKey: 'attention.act.bookPayout', role: 'primary', capability: 'post', input },
      { id: 'open', verb: null, labelKey: 'attention.act.openUmsatz', role: 'link', input: {}, deepLink: umsatz },
    ],
    reasonCode: 'members_in_line',
    reasonKey: null,
    consequenceKey: null,
    consequence: null,
  };
}
const ZERO = payoutItem('zahlhaus:zahlhaus:po_ev_0', 'attention.item.settlementPayoutOpen.title', { processor: 'Zahlhaus', day: '02.11.2026', count: 2 }, ZERO_INPUT);
const OPEN = payoutItem('zahlhaus:zahlhaus:open', 'attention.item.settlementOpenEvents.title', { processor: 'Zahlhaus', count: 3, through: '10.11.2026' }, OPEN_INPUT);
/** The sale with its stated VAT, the fee and the transfer that used it up (a payout of 0.00). */
const ZERO_PLAN = {
  entries: [
    {
      role: 'line',
      date: '2026-11-02',
      period: '2026-Q4',
      eventIds: ['ev_sale', 'ev_fee'],
      lines: [
        { account: acc('1060'), debit: 4_200 },
        { account: acc('3200'), credit: 4_200, taxCode: 'UST81', taxAmount: 315 },
        { account: acc('6800'), debit: 120 },
        { account: acc('1060'), credit: 120 },
      ],
    },
    // Critic LOW 4: a fee of the previous quarter books in an entry of its own, dated in that period.
    { role: 'period', date: '2026-09-30', period: '2026-Q3', eventIds: ['ev_old_fee'], lines: [{ account: acc('6800'), debit: 75 }, { account: acc('1060'), credit: 75 }] },
  ],
  planSha256: PLAN_A,
};
function world(over: Canned = {}): Canned {
  return {
    attention_list: ok(groupedOf([ZERO, OPEN], { grouping: 'by_kind' })),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    settlement_open_payouts: ok({
      payouts: [{ system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_0', payoutId: 'PO-0', day: '2026-11-02', bookedCount: 2, bookedMinor: 4_200, plan: ZERO_PLAN }],
      openEvents: [{ system: 'zahlhaus', processor: 'zahlhaus', throughDay: '2026-11-10', bookedCount: 3, bookedMinor: 4_200, plan: { entries: [], planSha256: PLAN_B } }],
      mode: 'members_in_line',
      graceDays: 7,
    }),
    book_settlement_payout: ok({ entries: ['je_1'] }),
    ...over,
  };
}
const rowOf = (text: RegExp) => (screen.getAllByText(text)[0] as HTMLElement).closest('.att-item') as HTMLElement;
const books = (calls: Call[]) => calls.filter((c) => c.action === 'book_settlement_payout');

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

describe('D216 W3: a payout Pendenz shows what it books and books exactly the item', () => {
  it('the payout of 0.00: its plan read-only (Soll, Haben, the stated MWST), the account names from the chart', async () => {
    renderHub(world());
    await screen.findAllByText(/Auszahlung von CHF 0\.00/);
    await settle();
    const row = rowOf(/Auszahlung von CHF 0\.00/);
    const plan = await waitFor(() => {
      const el = row.querySelector('[data-payout-plan]');
      if (el === null) throw new Error('no plan yet');
      return el as HTMLElement;
    });
    expect(within(plan).queryByRole('textbox')).toBeNull();
    expect(within(plan).queryByRole('combobox')).toBeNull();
    expect(plan).toHaveTextContent('42.00');
    // Judge round 4 (W3): the code in Swiss words when the chart's codes are read, else the code; its stated amount
    // follows because no line of the entry books it.
    expect(plan).toHaveTextContent(/(UST81|Umsatzsteuer 8\.1 %) 3\.15/);
    expect(plan).toHaveTextContent('1.20');
    // Critic LOW 4: the earlier period's entry too, under its own date.
    const earlier = plan.querySelector('[data-plan-entry="1"]') as HTMLElement;
    expect(earlier).toHaveTextContent(new Date().getFullYear() === 2026 ? '30.09.' : '30.09.2026');
    expect(earlier).toHaveTextContent('0.75');
    // Z9 (judge round 4): the plan's dates are list dates, the year only when it is not this year.
    expect(plan.querySelector('[data-plan-entry="0"] caption')?.textContent).toBe(new Date().getFullYear() === 2026 ? '02.11.' : '02.11.2026');
  });

  it('critic LOW 1: a plan whose digest is not the item\'s shows nothing and is read again', async () => {
    const other = { ...ZERO_PLAN, planSha256: 'd'.repeat(64) };
    const { calls } = renderHub(
      world({
        settlement_open_payouts: ok({
          payouts: [{ system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_0', payoutId: 'PO-0', day: '2026-11-02', bookedCount: 2, bookedMinor: 4_200, plan: other }],
          openEvents: [],
          mode: 'members_in_line',
          graceDays: 7,
        }),
      }),
    );
    await screen.findAllByText(/Auszahlung von CHF 0\.00/);
    await waitFor(() => expect(calls.filter((c) => c.action === 'settlement_open_payouts').length).toBeGreaterThanOrEqual(2));
    await settle();
    expect(rowOf(/Auszahlung von CHF 0\.00/).querySelector('[data-payout-plan]')).toBeNull();
  });

  it('Buchen on the payout of 0.00 sends book_settlement_payout with payoutEventId exactly as the item gives it', async () => {
    const { calls } = renderHub(world());
    await screen.findAllByText(/Auszahlung von CHF 0\.00/);
    await settle();
    fireEvent.click(within(rowOf(/Auszahlung von CHF 0\.00/)).getByRole('button', { name: 'Mit allen Teilen buchen' }));
    await waitFor(() => expect(books(calls)).toHaveLength(1));
    expect(books(calls)[0]?.input).toEqual({ workspaceId: 'ws_test', ...ZERO_INPUT });
  });

  it('Buchen on the open events sends book_settlement_payout with throughDay exactly as the item gives it', async () => {
    const { calls } = renderHub(world());
    await screen.findAllByText(/offene Ereignisse ohne Bankzeile/);
    await settle();
    fireEvent.click(within(rowOf(/offene Ereignisse ohne Bankzeile/)).getByRole('button', { name: 'Mit allen Teilen buchen' }));
    await waitFor(() => expect(books(calls)).toHaveLength(1));
    expect(books(calls)[0]?.input).toEqual({ workspaceId: 'ws_test', ...OPEN_INPUT });
    expect(books(calls)[0]?.input).not.toHaveProperty('payoutEventId');
  });

  it('payout_breakdown_changed: nothing booked, the list read again, the words say the payout changed', async () => {
    const { calls } = renderHub(world({ book_settlement_payout: { status: 409, body: { ok: false, error: 'payout_breakdown_changed', planSha256: 'c'.repeat(64) } } }));
    await screen.findAllByText(/Auszahlung von CHF 0\.00/);
    await settle();
    const before = calls.filter((c) => c.action === 'attention_list').length;
    fireEvent.click(within(rowOf(/Auszahlung von CHF 0\.00/)).getByRole('button', { name: 'Mit allen Teilen buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'attention_list').length).toBeGreaterThan(before));
    expect(await screen.findByText(/Die Auszahlung hat sich geändert/)).toBeInTheDocument();
  });

  it('the Umsatz link stays: the ⋯ opens the source in Umsatz', async () => {
    renderHub(world());
    await screen.findAllByText(/Auszahlung von CHF 0\.00/);
    await settle();
    const row = rowOf(/Auszahlung von CHF 0\.00/);
    fireEvent.click(within(row).getByRole('button', { name: /^Aktionen für/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Umsatz öffnen' }));
    expect(await screen.findByTestId('landed')).toHaveTextContent('/umsatz');
  });
});
