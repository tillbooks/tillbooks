/**
 * A42 §18: the rest on an old clearing account where the company meets it (`settlement.clearing_left_pendenz`): `book`, the row
 * in Pendenzen, and `account`, the mark in Konten. Both book the one entry they show, once, and take it back. Canned
 * transport over a small book of its own, invented data.
 */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { CapabilitiesContext } from '../../lib/capabilities';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { Attention } from '../Attention';
import { groupedOf } from '../Attention/testing';
import fixture from '../Accounts/accounts-figures.fixture.json';
import Accounts from '../Accounts';

type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refusal = (error: string, more: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...more } });
const old = fixture.accounts.find((a) => a.number === '1100')!;

const offer = (system: string, processor: string, accountId: string, accountNumber: string, to: string, minor: number) => ({
  system,
  processor,
  accountId,
  accountNumber,
  accountName: `Durchlaufkonto ${processor} alt`,
  balanceMinor: minor,
  transfer: { date: '2026-12-15', lines: minor > 0 ? [{ account: `id-${to}`, debit: minor }, { account: accountId, credit: minor }] : [{ account: accountId, debit: -minor }, { account: `id-${to}`, credit: -minor }] },
  to: { accountId: `id-${to}`, accountNumber: to, accountName: `Durchlaufkonto ${processor}`, balanceMinor: 1000 - minor },
  why: null,
});
type Offered = ReturnType<typeof offer>;
const ONE = offer('Ladenkasse', 'Zahlfix', old.id, '1100', '1096', 24500);
const TWO = offer('Webshop', 'Kartwerk', 'id-1097', '1097', '1098', 131845);

function Arrived() {
  const { pathname, search, state } = useLocation() as { pathname: string; search: string; state: { from?: { path: string } } | null };
  return (
    <>
      <p>{`${pathname}${search}, zurück nach ${state?.from?.path}`}</p>
      <Link to={state?.from?.path ?? '/'}>zurück</Link>
    </>
  );
}
/** The company switch: the page stays, as in the Studio. */
function Other() {
  const { setWorkspaceId } = useWorkspace();
  return <button type="button" onClick={() => setWorkspaceId('ws_other')}>andere Firma</button>;
}

type World = ReturnType<typeof world>['w'];

/** The setting names the place; the offers are what stands in the book. */
function world(where: 'book' | 'account' | 'show' | 'hide', { offers = [ONE] as Offered[], capabilities = ['read_books', 'post'] } = {}) {
  const w = { where: where as string, offers, posts: [] as Input[], reversals: [] as Input[], refuse: null as string | null, asks: 0, read: [] as unknown[], unread: false, slow: null as null | Promise<void>, hold: null as null | Promise<void>, lose: false, before: null as null | (() => void) };
  const entries = new Map<string, Offered>();
  const items = () =>
    w.offers.map((o) => {
      const deepLink = { route: '/umsatz', params: { tab: 'regeln', system: o.system, processor: o.processor } };
      return {
        queueId: 'settlement_clearing_left', entityKind: 'settlement_clearing', entityId: `${o.system}:${o.processor}:${o.accountId}`,
        titleKey: 'attention.item.settlementClearingLeft.title', titleParams: { account: o.accountNumber, processor: o.processor, to: o.to.accountNumber },
        amountMinor: o.balanceMinor, currency: 'CHF', since: o.transfer.date, urgency: 'open', deepLink,
        decisionOptions: [{ id: w.where === 'book' ? 'move_here' : 'open', verb: null, labelKey: 'attention.act.openTemplate', role: 'link', input: {}, deepLink }],
      };
    });
  const transport: Transport = async (action, raw) => {
    const input = (raw ?? {}) as Input;
    const elsewhere = input['workspaceId'] === 'ws_other';
    if ((action === 'post_entry' || action === 'reverse_entry') && w.hold !== null) await w.hold;
    if (action === 'list_accounts' || action === 'attention_list') w.read.push(input['workspaceId']);
    if (action === 'attention_list') return ok(groupedOf(!elsewhere && (w.where === 'book' || w.where === 'show') ? items() : []));
    if (action === 'list_accounts') return ok({ accounts: fixture.accounts });
    if (action === 'list_cost_centers') return ok({ costCenters: [] });
    if (action === 'vat_codes') return ok({ taxCodes: [] });
    if (action === 'get_company_profile') return ok({ profile: { fiscalYearStart: fixture.fiscalYearStart } });
    if (action === 'trial_balance') return ok(fixture.trial);
    if (action === 'settlement_clearing_question') {
      w.asks += 1;
      expect(Object.keys(input)).toEqual(['workspaceId']);
      const answer = { currency: 'CHF', where: w.where, offers: elsewhere ? [] : w.slow !== null && w.posts.length > 0 ? [TWO] : [...w.offers] };
      if (w.slow !== null && !elsewhere) await w.slow;
      return w.unread ? refusal('internal_error') : ok(answer);
    }
    if (action === 'post_entry') {
      w.posts.push(input);
      if (w.before !== null) {
        w.before();
        return refusal('transport_error');
      }
      if (w.refuse !== null) return refusal(w.refuse, { period: '2026-12' });
      const booked = w.offers.find((o) => JSON.stringify(o.transfer.lines) === JSON.stringify(input['lines']))!;
      const entryId = `e${w.posts.length}`;
      entries.set(entryId, booked);
      w.offers = w.offers.filter((o) => o !== booked);
      return w.lose ? refusal('transport_error') : ok({ entryId });
    }
    if (action === 'reverse_entry') {
      w.reversals.push(input);
      if (w.refuse !== null) return refusal(w.refuse, { period: '2026-12' });
      w.offers = [...w.offers, entries.get(input['entryId'] as string)!];
      return w.lose ? refusal('transport_error') : ok({ reversalId: 'r1' });
    }
    return ok();
  };
  const view = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
            <CapabilitiesContext.Provider value={{ whoami: null, refresh: () => undefined, can: (c) => capabilities.includes(c) }}>
              <Other />
              <MemoryRouter initialEntries={[where === 'account' || where === 'hide' ? '/accounts' : '/attention']}>
                <Routes>
                  <Route path="/attention" element={<Attention />} />
                  <Route path="/accounts" element={<Accounts />} />
                  <Route path="*" element={<Arrived />} />
                </Routes>
              </MemoryRouter>
            </CapabilitiesContext.Provider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { w, view };
}
const move = (name: RegExp = /^Umbuchen/) => screen.findByRole('button', { name });
const row = () => screen.findByRole('button', { name: 'Zahlfix: Rest auf altem Durchlaufkonto 1100' });
const mark = () => screen.findByRole('button', { name: 'Rest auf altem Durchlaufkonto', description: /1100/ });
const ready = async () => waitFor(async () => expect(await move()).toBeEnabled());

describe('book: the row in Pendenzen books the entry it shows', () => {
  it('says the whole entry, opens to both accounts now and afterwards, and closes again', async () => {
    const { view } = world('book');
    const title = await row();
    await ready();
    expect(document.querySelector('.att-row-meta')).toHaveTextContent('CHF 245.00 auf 1096, 15.12.2026');
    expect(title).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(title);
    const cells = [...document.querySelectorAll('.att-rest-table tr')].map((tr) => [...tr.children].map((c) => c.textContent));
    expect(cells).toEqual([
      ['Konto', 'Jetzt, CHF', 'Danach, CHF'],
      ['1100', 'Durchlaufkonto Zahlfix alt', '245.00', '0.00'],
      ['1096', 'Durchlaufkonto Zahlfix', '-235.00', '10.00'],
    ]);
    expect(await axe(view.container)).toHaveNoViolations();
    await userEvent.click(title);
    expect(document.querySelector('.att-rest-table')).toBeNull();
  });

  it('[INVARIANT] one click books exactly that entry, the row goes, and «Rückgängig» brings it back as it stood', async () => {
    const { w } = world('book');
    await userEvent.click(await row());
    await ready();
    await userEvent.click(await move(/^Umbuchen: CHF 245\.00 von 1100 auf 1096, 15\.12\.2026$/));
    expect(await screen.findByText('Umgebucht: CHF 245.00 von 1100 auf 1096, 15.12.2026')).toBeInTheDocument();
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]).toMatchObject({ workspaceId: 'ws_test', date: '2026-12-15', lines: ONE.transfer.lines, source: 'manual' });
    await waitFor(() => expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(w.reversals).toMatchObject([{ entryId: 'e1', date: '2026-12-15' }]);
    expect(await row()).toHaveAttribute('aria-expanded', 'true');
  });

  it('[INVARIANT] a second click books nothing: every «Umbuchen» waits until the list is read again', async () => {
    const { w } = world('book', { offers: [ONE, TWO] });
    await row();
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Umbuchen/ })[0]).toBeEnabled());
    let go = () => undefined as void;
    w.slow = new Promise((r) => (go = r));
    await userEvent.click(screen.getAllByRole('button', { name: /^Umbuchen/ })[0]!);
    for (const b of screen.getAllByRole('button', { name: /^Umbuchen/ })) {
      expect(b).toBeDisabled();
      await userEvent.click(b);
    }
    w.slow = null;
    go();
    await screen.findByText(/^Umgebucht/);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Umbuchen/ })).toHaveLength(1));
    expect(w.posts).toHaveLength(1);
    // The other provider's rest is its own entry, under its own key.
    await ready();
    await userEvent.click(await move());
    await waitFor(() => expect(w.posts).toHaveLength(2));
    expect(w.posts[1]).toMatchObject({ lines: TWO.transfer.lines });
    expect(w.posts[1]!['idempotencyKey']).not.toBe(w.posts[0]!['idempotencyKey']);
  });

  it('[INVARIANT] what somebody booked meanwhile, or what is another amount by now, is not booked', async () => {
    const { w } = world('book');
    await row();
    await ready();
    w.offers = [offer('Ladenkasse', 'Zahlfix', old.id, '1100', '1096', 9900)];
    await userEvent.click(await move());
    await waitFor(() => expect(document.querySelector('.att-row-meta')).toHaveTextContent('CHF 99.00 auf 1096'));
    expect(w.posts).toHaveLength(0);
    await ready();
    w.offers = [];
    await userEvent.click(await move());
    await waitFor(() => expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull());
    expect(w.posts).toHaveLength(0);
  });

  it('a locked month: nothing is booked, the row says so and leads to the Abschluss and back here', async () => {
    const { w } = world('book');
    await row();
    await ready();
    w.refuse = 'period_locked';
    await userEvent.click(await move());
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Periode ist gesperrt, es wurde nichts gebucht.');
    expect(screen.queryByText(/^Umgebucht/)).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'Abschluss öffnen' }));
    expect(screen.getByText('/abschluss?period=2026-12, zurück nach /attention')).toBeInTheDocument();
  });

  it('without the right to book the entry stands, and no button', async () => {
    world('book', { capabilities: ['read_books'] });
    await userEvent.click(await row());
    expect(await screen.findByText('Kein Recht zu buchen')).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('.att-rest-table')).not.toBeNull());
    expect(screen.queryByRole('button', { name: /^Umbuchen/ })).toBeNull();
  });

  it('money missing on the old account goes the other way, and the row says the amount without a sign', async () => {
    world('book', { offers: [offer('Ladenkasse', 'Zahlfix', old.id, '1100', '1096', -4000)] });
    await row();
    await ready();
    expect(document.querySelector('.att-row-meta')).toHaveTextContent('CHF 40.00 auf 1100, 15.12.2026');
    expect(await move(/^Umbuchen: CHF 40\.00 von 1096 auf 1100/)).toBeInTheDocument();
  });

  it('entries that cannot be read: the plain row, which opens the template', async () => {
    const { w } = world('book');
    w.unread = true;
    await waitFor(() => expect(w.asks).toBe(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Umbuchen/ })).toBeNull());
    await userEvent.click(await screen.findByText('Zahlfix: Rest auf altem Durchlaufkonto 1100'));
    expect(screen.getByText(/^\/umsatz\?tab=regeln&system=Ladenkasse&processor=Zahlfix/)).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);
  });
});

describe.each(['book', 'account'] as const)('%s: another company', (place) => {
  const booked = async () => {
    const { w } = world(place);
    await userEvent.click(await (place === 'book' ? row() : mark()));
    await ready();
    return w;
  };
  const leave = () => userEvent.click(screen.getByRole('button', { name: 'andere Firma' }));
  const silent = async () => {
    await waitFor(() => expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull());
    // Whatever was on its way has arrived by now.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Umgebucht|Zurückgenommen|gesperrt/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  };
  const held = (w: { hold: null | Promise<void> }) => {
    let go = () => undefined as void;
    w.hold = new Promise((r) => (go = r));
    return () => go();
  };

  it('[INVARIANT] a line that stands, a way back or a refused one, goes with its company', async () => {
    const w = await booked();
    await userEvent.click(await move());
    await screen.findByText(/^Umgebucht/);
    w.refuse = 'period_locked';
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('zurückgenommen');
    await leave();
    await silent();
  });

  it('[INVARIANT] a booking on its way is booked in its own company, once, and nothing is said in the other', async () => {
    const w = await booked();
    const go = held(w);
    await userEvent.click(await move());
    await leave();
    go();
    await waitFor(() => expect(w.posts).toHaveLength(1));
    await silent();
    expect(w.posts[0]).toMatchObject({ workspaceId: 'ws_test' });
  });

  it('[INVARIANT] a switch while the entry is asked for once more: nothing is booked', async () => {
    const w = await booked();
    let go = () => undefined as void;
    w.slow = new Promise((r) => (go = r));
    await userEvent.click(await move());
    await leave();
    w.slow = null;
    go();
    await silent();
    expect(w.posts).toHaveLength(0);
  });

  it.each([false, true])('[INVARIANT] a switch while the list is read again after the booking (its answer lost: %s): nothing of the old company comes up', async (lose) => {
    const w = await booked();
    w.lose = lose;
    // Every read below is of the old company until the switch.
    const asked = w.asks;
    const go = held(w);
    await userEvent.click(await move());
    await waitFor(() => expect(w.asks).toBe(asked + 1));
    let read = () => undefined as void;
    w.slow = new Promise((r) => (read = r));
    // The late answer still names a rest of the old company.
    go();
    await waitFor(() => expect(w.asks).toBe(asked + 2));
    await leave();
    if (place === 'account') await waitFor(() => expect(w.asks).toBe(asked + 3));
    w.slow = null;
    read();
    await silent();
    expect(w.read.at(-1)).toBe('ws_other');
  });

  it.each([null, 'period_locked'])('[INVARIANT] a way back on its way (%s) says nothing in the other company', async (refuse) => {
    const w = await booked();
    await userEvent.click(await move());
    await screen.findByText(/^Umgebucht/);
    w.refuse = refuse;
    const go = held(w);
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await leave();
    go();
    await waitFor(() => expect(w.reversals).toHaveLength(1));
    await silent();
  });

  const UNSURE = 'TILL hat keine Antwort erhalten. Ob gebucht wurde, zeigt das Journal.';

  it('[INVARIANT] a lost answer of an entry the books took: the line goes, not booked again, and nothing is claimed', async () => {
    const w = await booked();
    w.lose = true;
    await userEvent.click(await move());
    expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull());
    expect(screen.queryByText(/^Umgebucht/)).toBeNull();
    expect(w.posts).toHaveLength(1);
  });

  it.each([
    ['the setting was changed', (w: World) => void (w.where = 'show')],
    ['the offer went because of another booking', (w: World) => void (w.offers = [])],
    ['the rest has another amount', (w: World) => void (w.offers = [{ ...ONE, balanceMinor: 100, transfer: { ...ONE.transfer, lines: [] } }])],
  ])('[INVARIANT] a request that never arrived, and meanwhile %s: neither booked nor unchanged is said', async (_, meanwhile) => {
    const w = await booked();
    w.before = () => meanwhile(w);
    await userEvent.click(await move());
    expect(await screen.findByText(UNSURE)).toBeInTheDocument();
    expect(screen.queryByText(/Umgebucht|nichts geändert/)).toBeNull();
    expect(w.posts).toHaveLength(1);
  });

  it('[INVARIANT] a request that never arrived and the same entry still offered: nothing was changed, and the next click carries the same key', async () => {
    const w = await booked();
    w.before = () => undefined;
    await userEvent.click(await move());
    expect(await screen.findByText(/nichts geändert/)).toBeInTheDocument();
    w.before = null;
    await userEvent.click(await move());
    await screen.findByText(/^Umgebucht/);
    expect(w.posts.map((p) => p['idempotencyKey'])).toEqual([w.posts[0]!['idempotencyKey'], w.posts[0]!['idempotencyKey']]);
  });

  it('[INVARIANT] the books cannot be read after a lost answer either: the line says that nobody knows', async () => {
    const w = await booked();
    w.before = () => void (w.unread = true);
    await userEvent.click(await move());
    expect(await screen.findByText(UNSURE)).toBeInTheDocument();
    expect(screen.queryByText(/Umgebucht|nichts geändert/)).toBeNull();
  });

  it('[INVARIANT] a lost answer of the undo: what stands now is shown, and nothing is claimed', async () => {
    const w = await booked();
    await userEvent.click(await move());
    w.lose = true;
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText(UNSURE)).toBeInTheDocument();
    expect(await move()).toBeInTheDocument();
    expect(screen.queryByText(/Zurückgenommen|nichts geändert/)).toBeNull();
  });
});

it('show: the row opens the template and no offer is read', async () => {
  const { w } = world('show');
  await screen.findByText('Zahlfix: Rest auf altem Durchlaufkonto 1100');
  expect(screen.queryByRole('button', { name: /^Umbuchen/ })).toBeNull();
  expect(w.asks).toBe(0);
});

describe('account: the mark in Konten', () => {
  it('[INVARIANT] stands at that account alone, opens the entry below it, books it by its button and takes it back', async () => {
    const { w, view } = world('account');
    const sign = await mark();
    expect(screen.getAllByRole('button', { name: /Rest auf altem Durchlaufkonto/ })).toHaveLength(1);
    expect(sign.closest('tr')).toHaveTextContent('1100');
    await userEvent.click(sign);
    expect(sign).toHaveAttribute('aria-expanded', 'true');
    expect(sign.closest('tr')!.nextElementSibling).toHaveTextContent('CHF 245.00 von 1100 auf 1096, 15.12.2026');
    expect(await axe(view.container)).toHaveNoViolations();
    expect(w.posts).toHaveLength(0);
    await userEvent.click(await move());
    expect(await screen.findByText('Umgebucht: CHF 245.00 von 1100 auf 1096, 15.12.2026')).toBeInTheDocument();
    expect(w.posts).toMatchObject([{ date: '2026-12-15', lines: ONE.transfer.lines }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await mark()).toBeInTheDocument();
    expect(w.reversals).toHaveLength(1);
  });

  it('a locked month and no right to book are said below the account', async () => {
    const { w } = world('account');
    await userEvent.click(await mark());
    w.refuse = 'period_locked';
    await userEvent.click(await move());
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Periode ist gesperrt, es wurde nichts gebucht.');
    await userEvent.click(screen.getByRole('link', { name: 'Abschluss öffnen' }));
    expect(screen.getByText('/abschluss?period=2026-12, zurück nach /accounts')).toBeInTheDocument();
    // Back again: the entry stands open as it was left, and the refusal is over.
    await userEvent.click(screen.getByRole('link', { name: 'zurück' }));
    expect(await screen.findByText('CHF 245.00 von 1100 auf 1096, 15.12.2026')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('without the right to book the entry stands, and no button', async () => {
    world('account', { capabilities: ['read_books'] });
    await userEvent.click(await mark());
    expect(await screen.findByText('Kein Recht zu buchen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Umbuchen/ })).toBeNull();
  });

  it('any other setting: no mark', async () => {
    const { w } = world('hide');
    await waitFor(() => expect(w.asks).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: /Rest auf altem/ })).toBeNull();
  });
});
