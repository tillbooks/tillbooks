/**
 * A42 §18 in the Studio: a changed clearing account asks from which day it counts, the days nobody told are proposed as a
 * list, and what is left on the old account is shown as the entry that would move it. Canned transport, invented data.
 */
import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { SettlementTemplateEditor } from './SettlementTemplateEditor';
// The engine's own list_accounts answer for the shipped chart (pinned by test/accounts/studio-list-accounts-fixture.test.mjs).
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refusal = (error: string, more: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...more } });
const CHART = listAccountsFixture.accounts;
/** Two clearing accounts somebody added beside the chart: a recorded asset row with its own id, number and name. */
const added = (id: string, number: string, name: string) => ({ ...CHART.find((a) => a.type === 'asset')!, id, number, name });
const ACCOUNTS = [...CHART.filter((a) => a.number !== '1095' && a.number !== '1096'), added('a1', '1095', 'Durchlaufkonto'), added('a2', '1096', 'Durchlaufkonto neu')];
const LEFT = { accountNumber: '1095', balanceMinor: 10486, transfer: { date: '2026-11-04', lines: [{ account: 'a2', debit: 10486 }, { account: 'a1', credit: 10486 }] }, why: null };
type Input = Record<string, unknown>;

/** Where a link led, and what its way back is. */
function Arrived() {
  const { state, search } = useLocation() as { state: { from?: { path: string } } | null; search: string };
  return <p>{`Abschluss ${search}, zurück nach ${state?.from?.path}`}</p>;
}

/** An engine with one used source on 1095 (last booking 03.11.2026), or one that changed to 1096 before days were kept. */
function world({ confirmed = true, live = true } = {}) {
  const row = (accountId: string, from: string | null = null) => ({ accountId, accountNumber: ACCOUNTS.find((a) => a.id === accountId)!.number, from });
  const w = { kinds: {} as unknown, account: confirmed ? 'a1' : 'a2', days: [row(confirmed ? 'a1' : 'a2')], confirmed, sets: [] as Input[], posts: [] as Input[], reversals: [] as Input[], refuse: null as string | null, slow: null as null | Promise<void>, asks: [] as Input[], undo: undefined as undefined | null | (() => Promise<unknown>), left: [] as unknown[], unread: false, cut: false, after: [LEFT] as unknown[] };
  const template = () => ({ clearingAccountId: w.account, kinds: w.kinds });
  const transport: Transport = async (action, raw) => {
    const input = raw as Input;
    if (action === 'list_accounts') return ok({ accounts: ACCOUNTS });
    if (action === 'vat_codes') return ok({ taxCodes: [] });
    if (action === 'get_settlement_template') return ok({ templates: [{ template: template(), clearingDays: w.days, clearingConfirmed: w.confirmed }] });
    if (action === 'settlement_clearing_question') {
      w.asks.push(input);
      const closedPeriods = input['clearingFrom'] === 'beginning' ? [{ period: '2026-09', payoutsMinor: 7000, thenMinor: 0 }] : [];
      const then = w.confirmed ? w.days : [row('a1'), row('a2', '2026-11-04')];
      if (w.slow !== null) await w.slow;
      if (w.unread) return refusal('transport_error');
      return ok({ currency: 'CHF', asks: true, lastDay: '2026-11-03', from: '2026-11-04', confirmed: w.confirmed, days: w.days, then, closedPeriods, rules: [], left: w.left });
    }
    if (action === 'post_entry') {
      w.posts.push(input);
      w.unread = w.cut;
      if (w.refuse !== null) return refusal(w.refuse, { period: '2026-11' });
      w.left = [];
      return ok({ entryId: 'e1' });
    }
    if (action === 'reverse_entry') {
      w.reversals.push(input);
      if (w.refuse !== null) return refusal(w.refuse, { period: '2026-11' });
      w.left = w.after;
      return ok({ reversalId: 'e2' });
    }
    w.sets.push(input);
    const to = input['clearingAccountId'] as string;
    const days = input['clearingDays'] as { accountId: string; from?: string }[] | undefined;
    const from = input['clearingFrom'] as string | undefined;
    if (to !== w.account && days === undefined && from === undefined) return refusal('clearing_from_required', { from: '2026-11-04' });
    if (days !== undefined) w.days = days.map((d) => row(d.accountId, d.from ?? null));
    else if (from !== undefined) w.days = from === 'beginning' ? [row(to)] : [...w.days, row(to, from)];
    if (to === 'a2' && days === undefined) w.left = w.after;
    w.account = to;
    w.kinds = input['kinds'] ?? w.kinds;
    w.confirmed = true;
    return ok({ changed: true, template: template(), clearingDays: w.days, clearingConfirmed: true });
  };
  // As the rules of Umsatz hold it: a stored template is read again.
  function Host() {
    const [version, setVersion] = useState(0);
    return (
      <SettlementTemplateEditor
        workspaceId="ws_test"
        system="kurswerk"
        processor="zahlfix"
        canPost
        live={live}
        version={version}
        onStored={(undo) => {
          w.undo = undo;
          setVersion((n) => n + 1);
        }}
      />
    );
  }
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale="de-CH">
        <MemoryRouter initialEntries={['/umsatz?tab=regeln']}>
          <Routes>
            <Route path="/umsatz" element={<Host />} />
            <Route path="/abschluss" element={<Arrived />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
  return w;
}
async function pick(name: string, option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name }));
  await userEvent.click(screen.getByRole('option', { name: option }));
}
const take = async () => userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));

describe('«gilt ab» of a clearing account', () => {
  it('a used account asks for the day, filled in with the day after the last booking, and nothing is stored before', async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    expect(await screen.findByRole('combobox', { name: 'Gilt ab' })).toHaveTextContent('04.11.2026');
    expect(w.account).toBe('a1');
    expect(screen.queryByText(/Nicht gespeichert/)).toBeNull();
    await take();
    await waitFor(() => expect(w.sets.at(-1)).toMatchObject({ clearingAccountId: 'a2', clearingFrom: '2026-11-04' }));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Gilt ab' })).toBeNull());
  });

  it('what else is picked meanwhile is stored, without the account', async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await screen.findByRole('combobox', { name: 'Gilt ab' });
    await pick('Reserve: Buchung', 'Mich fragen');
    await waitFor(() => expect(w.sets.at(-1)).toMatchObject({ clearingAccountId: 'a1', kinds: { reserve: { action: 'attention' } } }));
    expect(screen.getByRole('combobox', { name: 'Gilt ab' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Durchlaufkonto' })).toHaveTextContent('1096');
  });

  it('from the beginning: the locked month whose payouts change is said before it is taken', async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await pick('Gilt ab', 'Von Anfang an');
    expect(await screen.findByText(/September 2026 ist gesperrt: Auszahlungen .*70\.00 werden .*0\.00/)).toBeInTheDocument();
    await take();
    await waitFor(() => expect(w.sets.at(-1)).toMatchObject({ clearingFrom: 'beginning' }));
  });

  it('from the beginning: what stands on the account it lets go of is said before it is taken, and only then', async () => {
    const w = world();
    w.left = [{ ...LEFT, balanceMinor: -10810 }, { ...LEFT, accountNumber: '1000', why: 'other_source', heldByOther: true, transfer: null }, { ...LEFT, accountNumber: '1011', why: 'other_source', transfer: null }];
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await screen.findByRole('combobox', { name: 'Gilt ab' });
    expect(screen.queryByText(/108\.10/)).toBeNull();
    await pick('Gilt ab', 'Von Anfang an');
    expect(await screen.findByText(/[-−–]\s?108\.10.*1095/)).toBeInTheDocument();
    expect(screen.queryByText(/1000/)).toBeNull();
    expect(screen.getByText(/1011/)).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);
    expect(w.account).toBe('a1');
  });

  it('a balance that is only named keeps its sign, a transfer says its direction', async () => {
    const w = world();
    w.after = [{ ...LEFT, balanceMinor: -54050, why: 'other_bookings', transfer: null }, { ...LEFT, accountNumber: '1011', balanceMinor: 54050, why: 'other_bookings', transfer: null }];
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await take();
    expect(await screen.findByText(/[-−–]\s?540\.50 auf 1095/)).toBeInTheDocument();
    expect(screen.getByText(/540\.50 auf 1011/).textContent).not.toMatch(/[-−–]\s?540/);
  });

  it('what is left is shown as the entry that would move it, and booked by its button alone', async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await take();
    expect(await screen.findByText(/104\.86 von 1095 auf 1096, 04\.11\.2026/)).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(w.posts[0]).toMatchObject({ date: '2026-11-04', lines: LEFT.transfer.lines });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull());
  });

  const offered = async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await take();
    await screen.findByRole('button', { name: 'Umbuchen' });
    return w;
  };

  it('«Rückgängig» takes the booked entry back on its own day, and the entry is offered again', async () => {
    const w = await offered();
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    expect(await screen.findByText(/^Umgebucht: .*104\.86 von 1095 auf 1096, 04\.11\.2026$/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(w.reversals).toHaveLength(1));
    expect(w.reversals[0]).toMatchObject({ entryId: 'e1', date: '2026-11-04' });
    expect(await screen.findByRole('button', { name: 'Umbuchen' })).toBeInTheDocument();
    // Booked again: a new entry, never the first one's key.
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(w.posts).toHaveLength(2));
    expect(w.posts[1]!['idempotencyKey']).not.toBe(w.posts[0]!['idempotencyKey']);
  });

  it('a way back the books refuse says so, and the entry stays booked', async () => {
    const w = await offered();
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await screen.findByText(/^Umgebucht/);
    w.refuse = 'period_locked';
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Periode ist gesperrt, es wurde nichts zurückgenommen.');
    expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Abschluss öffnen' }));
    expect(screen.getByText('Abschluss ?period=2026-11, zurück nach /umsatz?tab=regeln')).toBeInTheDocument();
  });

  it('[INVARIANT] the button waits for the answer after the booking', async () => {
    const w = await offered();
    const real = w.posts.push.bind(w.posts);
    let answer = () => undefined as void;
    // From the post on, the question takes its time.
    w.posts.push = (...x: Input[]) => {
      w.slow = new Promise((r) => (answer = r));
      return real(...x);
    };
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(await screen.findByText(/^Umgebucht/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Umbuchen' })).toBeDisabled();
    answer();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull());
    expect(w.posts).toHaveLength(1);
  });

  it('[INVARIANT] an entry somebody booked meanwhile is not booked again', async () => {
    const w = await offered();
    w.left = [];
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull());
    expect(w.posts).toHaveLength(0);
  });

  it('[INVARIANT] no key takes the booking back, and a template stored after it ends its line', async () => {
    const w = await offered();
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await screen.findByText(/^Umgebucht/);
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(w.reversals).toHaveLength(0);
    expect(screen.getByText(/^Umgebucht/)).toBeInTheDocument();
    await pick('Reserve: Buchung', 'Mich fragen');
    await waitFor(() => expect(screen.queryByText(/^Umgebucht/)).toBeNull(), { timeout: 2000 });
  });

  it('[INVARIANT] a month locked while the entry stands: the entry shown is asked for, refused and said, never booked on another day', async () => {
    const w = await offered();
    w.refuse = 'period_locked';
    w.left = [{ ...LEFT, transfer: { ...LEFT.transfer, date: '2027-01-01' } }];
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Periode ist gesperrt, es wurde nichts gebucht.');
    expect(w.posts.map((p) => p['date'])).toEqual(['2026-11-04']);
    expect(screen.getByText(/auf 1096, 04\.11\.2026/)).toBeInTheDocument();
  });

  it('a lost answer: the second click books nothing more, and the word of the failure goes', async () => {
    const w = await offered();
    w.refuse = 'transport_error';
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    // The books had taken it.
    w.left = [];
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Umbuchen' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(w.posts).toHaveLength(1);
  });

  it('[INVARIANT] the books cannot be read after a lost answer either: nowhere on the page it says that nothing was changed, also after a second click', async () => {
    const w = await offered();
    w.refuse = 'transport_error';
    w.cut = true;
    const go = screen.getByRole('button', { name: 'Umbuchen' });
    for (const _ of ['the booking', 'a second click']) {
      await userEvent.click(go);
      await waitFor(() => expect(go).toBeEnabled());
      expect(await screen.findAllByRole('alert')).toHaveLength(1);
      expect(screen.getByRole('alert')).toHaveTextContent('Ob gebucht wurde, zeigt das Journal.');
      expect(screen.queryByText(/nichts geändert/)).toBeNull();
    }
    expect(w.posts).toHaveLength(1);
  });

  it('a booking taken back another way meanwhile: the entry is offered again and nothing untrue is said', async () => {
    const w = await offered();
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    await screen.findByText(/^Umgebucht/);
    w.refuse = 'already_reversed';
    w.left = w.after;
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByRole('button', { name: 'Umbuchen' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
  });

  it('a month locked meanwhile: nothing is booked, and the way leads to Abschluss and back here', async () => {
    const w = await offered();
    w.refuse = 'period_locked';
    await userEvent.click(screen.getByRole('button', { name: 'Umbuchen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Periode ist gesperrt, es wurde nichts gebucht.');
    expect(screen.queryByText(/^Umgebucht/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Umbuchen' })).toBeEnabled();
    await userEvent.click(screen.getByRole('link', { name: 'Abschluss öffnen' }));
    expect(screen.getByText('Abschluss ?period=2026-11, zurück nach /umsatz?tab=regeln')).toBeInTheDocument();
  });

  it('the way back puts the account and its days back', async () => {
    const w = world();
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await take();
    await waitFor(() => expect(typeof w.undo).toBe('function'));
    await act(async () => {
      await w.undo!();
    });
    expect(w.sets.at(-1)).toMatchObject({ clearingAccountId: 'a1', clearingDays: [{ accountId: 'a1' }] });
  });

  it('days nobody told: the list stands filled in, and is stored whole', async () => {
    const w = world({ confirmed: false });
    expect(await screen.findByRole('group', { name: 'Gilt ab' })).toHaveTextContent('Gilt ab1095Von Anfang an1096');
    await take();
    await waitFor(() => expect(w.sets.at(-1)).toMatchObject({ clearingAccountId: 'a2', clearingDays: [{ accountId: 'a1' }, { accountId: 'a2', from: '2026-11-04' }] }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Gilt ab' })).toBeNull());
    expect(w.undo).toBeNull();
  });

  it('as a form with its own button it asks as well', async () => {
    const w = world({ live: false });
    await pick('Durchlaufkonto', '1096 Durchlaufkonto neu');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await take();
    await waitFor(() => expect(w.sets.at(-1)).toMatchObject({ clearingAccountId: 'a2', clearingFrom: '2026-11-04' }));
    expect(await screen.findByText('Gespeichert')).toBeInTheDocument();
  });
});
