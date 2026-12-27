/**
 * D243 R03, the Kasse tab Tagesumsatz (layout A): the list with its row detail, the day report, the form with the
 * engine's live net and tax and the tender-sum check, and «Buchen». Synthetic data; copy read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { WorkspaceProvider } from '../../../app/workspace';
import Tagesumsatz from './index';
import type { TagesumsatzProps } from './Tagesumsatz';
import { francsToMinor, payloadOf, tenderDifference } from './model';
import de from './messages.de-CH.json';
import { cells, filterBy, sortBy } from '../tableTestKit';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, calls: { action: string; input: Record<string, unknown> }[]): Transport {
  return async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
}

const DAY = {
  id: 'takings_1',
  day: '2037-03-02',
  dayTo: '2037-03-02',
  entryId: 'entry_1',
  entryStatus: 'posted',
  grossMinor: 14914,
  netMinor: 14000,
  taxMinor: 914,
  text: null,
  lines: [
    { taxCode: 'UST81', rateBp: 810, grossMinor: 10810, netMinor: 10000, taxMinor: 810 },
    { taxCode: 'UST26', rateBp: 260, grossMinor: 4104, netMinor: 4000, taxMinor: 104 },
  ],
  tenders: [
    { tender: 'cash', amountMinor: 9914, currency: 'CHF', foreignMinor: null, voucherNumber: null },
    { tender: 'card', amountMinor: 5000, currency: 'CHF', foreignMinor: null, voucherNumber: null },
  ],
};

const canned = (over: Canned = {}): Canned => ({
  list_cash_takings: ok({ takings: [DAY] }),
  cash_takings_day_report: ok({ days: 1, grossMinor: 14914, byRate: [{ taxCode: 'UST81', rateBp: 810, grossMinor: 10810, netMinor: 10000, taxMinor: 810 }], byTender: [{ tender: 'cash', currency: 'CHF', amountMinor: 9914 }] }),
  preview_cash_takings: (input) => {
    const lines = (input['lines'] as { grossMinor: number }[]).map((l) => ({ taxCode: 'UST81', rateBp: 810, grossMinor: l.grossMinor, netMinor: Math.round(l.grossMinor / 1.081), taxMinor: l.grossMinor - Math.round(l.grossMinor / 1.081) }));
    const gross = lines.reduce((s, l) => s + l.grossMinor, 0);
    const net = lines.reduce((s, l) => s + l.netMinor, 0);
    return ok({ lines, grossMinor: gross, netMinor: net, taxMinor: gross - net, warnings: [] });
  },
  post_cash_takings: ok({ takings: DAY, entryId: 'entry_2', warnings: [] }),
  ...over,
});

const IN_CHF: Canned = { get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }) };
/** The shared list names the currency once, in the column's head. */
const grossHead = (currency: string) => screen.findByRole('button', { name: new RegExp(`^${de.tagesumsatz.col.gross} ${currency}`) });

function renderTab(c: Canned, props: TagesumsatzProps = {}, own?: Transport) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  render(
    <TillClientProvider client={new TillClient(own ?? transport(c, calls))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Tagesumsatz {...props} />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

const T = de.tagesumsatz;

describe('Tagesumsatz model', () => {
  it('reads francs to Rappen and refuses what is not an amount', () => {
    expect(francsToMinor('108.10')).toBe(10810);
    expect(francsToMinor("1'080,5")).toBe(108050);
    expect(francsToMinor('12.345')).toBeNull();
    expect(francsToMinor('')).toBeNull();
  });
  it('the tender-sum check is the paid minus the gross', () => {
    expect(tenderDifference([{ rate: '8.1', gross: '100' }], [{ tender: 'cash', amount: '90' }])).toBe(-1000);
    expect(payloadOf([{ rate: '8.1', gross: '100' }], [{ tender: 'cash', amount: '' }])).toBeNull();
  });
});

describe('Tagesumsatz tab, layout A', () => {
  it('the shared list: the days sort by total, filter by state, and name the currency once in the head', async () => {
    window.localStorage.clear();
    const day = (id: string, date: string, grossMinor: number, entryStatus = 'posted') => ({ ...DAY, id, day: date, dayTo: date, grossMinor, entryStatus });
    renderTab(canned({ list_cash_takings: ok({ takings: [day('a', '2037-03-04', 100_000), day('b', '2037-03-03', 9_000, 'reversed'), day('c', '2037-03-02', 20_000)] }), ...IN_CHF }));
    await grossHead('CHF');
    expect(cells('total')).toEqual(["1'000.00", '90.00', '200.00']);
    await sortBy(new RegExp(`^${T.col.gross} CHF`));
    expect(["90.00,200.00,1'000.00", "1'000.00,200.00,90.00"]).toContain(cells('total').join());
    await filterBy(T.col.status, T.status.reversed);
    expect(cells('total')).toEqual(['90.00']);
    window.localStorage.clear();
  });

  it('a day booked while a filter would hide it shows, and the filter goes', async () => {
    window.localStorage.clear();
    const day = (id: string, date: string, entryStatus: string, grossMinor: number) => ({ ...DAY, id, day: date, dayTo: date, grossMinor, entryStatus });
    const before = [day('a', '2037-03-04', 'posted', 100_000), day('b', '2037-03-03', 'reversed', 9_000)];
    let posted = false;
    renderTab(canned({
      ...IN_CHF,
      list_cash_takings: () => ok({ takings: posted ? [day('new', '2037-03-05', 'posted', 10_810), ...before] : before }),
      post_cash_takings: () => {
        posted = true;
        return ok({ takings: day('new', '2037-03-05', 'posted', 10_810), entryId: 'e', warnings: [] });
      },
    }));
    await grossHead('CHF');
    await filterBy(T.col.status, T.status.reversed);
    expect(cells('total')).toEqual(['90.00']);
    await userEvent.click(screen.getByRole('button', { name: T.add }));
    await userEvent.type(screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %')), '108.10');
    await userEvent.type(screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash)), '108.10');
    await waitFor(() => expect((screen.getByRole('button', { name: T.post }) as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    await waitFor(() => expect(cells('total')).toEqual(['108.10', "1'000.00", '90.00']));
    window.localStorage.clear();
  });

  it('a day with francs and euros in cash says both under Bar', async () => {
    window.localStorage.clear();
    const cash = (amountMinor: number, currency: string, foreignMinor: number | null) => ({ ...DAY.tenders[0], tender: 'cash', amountMinor, currency, foreignMinor, voucherNumber: null });
    renderTab(canned({ list_cash_takings: ok({ takings: [{ ...DAY, grossMinor: 15_000, tenders: [cash(10_000, 'CHF', null), cash(5_000, 'EUR', 5_300)] }] }), ...IN_CHF }));
    await grossHead('CHF');
    expect(cells('tender-cash')).toEqual(['150.00']);
  });

  it('lists the booked days; a row opens in place with its lines and tenders', async () => {
    renderTab(canned());
    const row = (await screen.findAllByText('149.14', { exact: false }))[0] as HTMLElement;
    const tr = row.closest('tr') as HTMLElement;
    expect(within(tr).getByText(T.status.posted)).toBeTruthy();
    await userEvent.click(tr);
    // The shared list (layout A): the row's chevron carries aria-expanded.
    expect(within(tr).getByRole('button', { expanded: true })).toBeTruthy();
    expect(screen.getAllByText(/8\.1 %/).length).toBeGreaterThan(0);
  });

  it('an opened day names each VAT rate with its net and MWST, and repeats no tender the row already shows', async () => {
    renderTab(canned());
    const row = (await screen.findAllByText('149.14', { exact: false }))[0] as HTMLElement;
    await userEvent.click(row.closest('tr') as HTMLElement);
    const detail = document.querySelector('.tagesumsatz__detail') as HTMLElement;
    expect(within(detail).getByText('8.1 %')).toBeTruthy();
    expect(detail.textContent).toContain(T.col.net);
    expect(detail.textContent).toContain(T.col.tax);
    expect(within(detail).queryByText(T.tender.cash)).toBeNull();
    expect(detail.querySelector('ul, li')).toBeNull();
  });

  it('the form: live net and tax from the engine, the tender-sum check, Buchen posts once with one key', async () => {
    const calls = renderTab(canned());
    await userEvent.click(await screen.findByRole('button', { name: T.add }));
    await userEvent.type(screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %')), '108.10');
    await userEvent.type(screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash)), '100');
    expect((await screen.findByTestId('diff')).textContent).toContain('8.10');
    const post = screen.getByRole('button', { name: T.post });
    expect((post as HTMLButtonElement).disabled).toBe(true);
    const amount = screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash));
    await userEvent.clear(amount);
    await userEvent.type(amount, '108.10');
    await waitFor(() => expect(screen.queryByTestId('diff')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('totals').textContent).toContain('100.00'));
    await waitFor(() => expect((screen.getByRole('button', { name: T.post }) as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'post_cash_takings').length).toBe(1));
    const sent = calls.find((c) => c.action === 'post_cash_takings')?.input as Record<string, unknown>;
    expect(sent['lines']).toEqual([{ rate: 8.1, grossMinor: 10810 }]);
    expect(sent['tenders']).toEqual([{ tender: 'cash', amountMinor: 10810 }]);
    expect(typeof sent['idempotencyKey']).toBe('string');
  });

  it('the figures carry the currency of the book, which the engine answers them in, never the one of a euro Kasse', async () => {
    const euro = { ...DAY, tenders: [{ tender: 'cash', amountMinor: 14914, currency: 'EUR', foreignMinor: 15699, voucherNumber: null }] };
    renderTab(canned({ list_cash_takings: ok({ takings: [euro] }), get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }) }), { registerId: 'kasse_eur' });
    await grossHead('CHF');
    const tr = screen.getAllByText('149.14')[0]!.closest('tr') as HTMLElement;
    expect(tr.closest('table')!.textContent).not.toContain('EUR');
    await userEvent.click(tr);
    const detail = document.querySelector('.tagesumsatz__detail') as HTMLElement;
    expect(detail.textContent).toContain('CHF 100.00');
    // The euros taken stand beside, in euros.
    expect(detail.textContent).toContain('EUR 156.99');
  });

  it('a book kept in euros says EUR, and one whose currency cannot be read says none', async () => {
    renderTab(canned({ get_company_profile: ok({ profile: { baseCurrency: 'EUR' } }) }));
    await grossHead('EUR');
    expect(cells('total')).toEqual(['149.14']);
    expect(document.body.textContent).not.toContain('CHF');
    cleanup();
    renderTab(canned());
    await screen.findAllByText('149.14', { exact: false });
    expect(document.body.textContent).not.toMatch(/CHF|EUR/);
  });

  it('a day that already has takings on this Kasse is said before it is booked, and booking stays possible', async () => {
    const plain = canned().preview_cash_takings as (input: Record<string, unknown>) => RestResponse;
    const calls = renderTab(
      canned({
        preview_cash_takings: (input) => {
          const r = plain(input);
          return { ...r, body: { ...r.body, warnings: ['takings_same_day: takings takings_1 (2037-03-02 to 2037-03-02) already stand on this Kasse'] } as RestResponse['body'] };
        },
      }),
      { registerId: 'kasse_2' },
    );
    await userEvent.click(await screen.findByRole('button', { name: T.add }));
    await userEvent.type(screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %')), '10');
    await userEvent.type(screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash)), '10');
    expect(await screen.findByTestId('same-day')).toHaveTextContent(T.refusal.takings_same_day);
    expect(document.body.textContent).not.toContain('takings_1');
    expect(screen.getByRole('button', { name: T.post })).toBeEnabled();
    // Asked about the Kasse the takings go to, not the default one.
    expect(calls.filter((c) => c.action === 'preview_cash_takings').every((c) => c.input['registerId'] === 'kasse_2')).toBe(true);
  });

  it('the currency comes from the Kassen, which a cashier without any other right may read', async () => {
    renderTab(canned({ list_cash_registers: ok({ registers: [], baseCurrency: 'CHF' }), get_company_profile: { status: 403, body: { ok: false, error: 'permission_denied' } } }));
    await grossHead('CHF');
    expect(cells('total')).toEqual(['149.14']);
  });

  it.each(['the day', 'the Kasse'])('another %s alone: «Buchen» waits for its answer, and its warning is said', async (what) => {
    let go = () => undefined as void;
    const answers = canned();
    const slow: Transport = async (action, input) => {
      const given = input as Record<string, unknown>;
      const entry = answers[action];
      const r = entry === undefined ? { status: 404, body: { ok: false as const, error: 'unknown_action' } } : typeof entry === 'function' ? entry(given) : entry;
      if (action !== 'preview_cash_takings' || (given['registerId'] === 'kasse_1' && given['day'] !== '2037-03-02')) return r;
      await new Promise<void>((done) => (go = done));
      return { ...r, body: { ...r.body, warnings: ['takings_same_day: takings takings_1'] } as RestResponse['body'] };
    };
    const view = (registerId: string) => (
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Tagesumsatz registerId={registerId} />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    );
    const client = new TillClient(slow);
    const page = render(view('kasse_1'));
    await userEvent.click(await screen.findByRole('button', { name: T.add }));
    await userEvent.type(screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %')), '10');
    await userEvent.type(screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash)), '10');
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
    if (what === 'the Kasse') page.rerender(view('kasse_2'));
    else {
      const day = screen.getByRole('textbox', { name: T.col.day });
      fireEvent.change(day, { target: { value: '02.03.2037' } });
      fireEvent.blur(day);
    }
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeDisabled());
    expect(screen.queryByTestId('same-day')).toBeNull();
    await waitFor(() => {
      go();
      expect(screen.getByTestId('same-day')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: T.post })).toBeEnabled();
  });

  const filled = async () => {
    await userEvent.click(await screen.findByRole('button', { name: T.add }));
    await userEvent.type(screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %')), '10');
    await userEvent.type(screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash)), '10');
  };
  const booked = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => c.action === 'post_cash_takings').map((c) => c.input);

  it('takings somebody else booked meanwhile: said, not booked, and the next press books knowing of them', async () => {
    const plain = canned().preview_cash_takings as (input: Record<string, unknown>) => RestResponse;
    let standing: string[] = [];
    const calls = renderTab(
      canned({
        preview_cash_takings: (input) => {
          const r = plain(input);
          return { ...r, body: { ...r.body, sameDayTakings: standing, warnings: standing.map((id) => `takings_same_day: takings ${id}`) } as RestResponse['body'] };
        },
        post_cash_takings: (input) => {
          if ((input['sameDaySeen'] as string[]).includes('takings_9')) return ok({ takings: DAY, entryId: 'entry_2', warnings: [] });
          standing = ['takings_9'];
          return { status: 422, body: { ok: false, error: 'takings_same_day_new' } };
        },
      }),
    );
    await filled();
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    expect(await screen.findByTestId('same-day')).toHaveTextContent(T.refusal.takings_same_day_new);
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    await waitFor(() => expect(screen.queryByRole('button', { name: T.post })).toBeNull());
    expect(booked(calls).map((i) => i['sameDaySeen'])).toEqual([[], ['takings_9']]);
    expect(new Set(booked(calls).map((i) => i['idempotencyKey'])).size).toBe(2);
  });

  it('after a lost connection the button comes back by itself, and an answer lost while booking is the same act again', async () => {
    const plain = canned().preview_cash_takings as (input: Record<string, unknown>) => RestResponse;
    const nothing: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };
    let line = false;
    let posts = 0;
    const calls = renderTab(canned({ preview_cash_takings: (input) => (line ? plain(input) : nothing), post_cash_takings: () => (posts++ === 0 ? nothing : ok({ takings: DAY, entryId: 'entry_2', warnings: [] })) }));
    await filled();
    expect(await screen.findByRole('alert')).toHaveTextContent(T.refusal.transport_error);
    expect(screen.getByRole('button', { name: T.post })).toBeDisabled();
    line = true;
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    expect(await screen.findByRole('alert')).toHaveTextContent(T.refusal.transport_error);
    await userEvent.click(screen.getByRole('button', { name: T.post }));
    await waitFor(() => expect(screen.queryByRole('button', { name: T.post })).toBeNull());
    expect(new Set(booked(calls).map((i) => i['idempotencyKey'])).size).toBe(1);
  });

  it('without a word from the browser the lost preview is asked for again after a pause', async () => {
    const plain = canned().preview_cash_takings as (input: Record<string, unknown>) => RestResponse;
    let line = false;
    renderTab(canned({ preview_cash_takings: (input) => (line ? plain(input) : { status: 0, body: { ok: false, error: 'transport_error' } }) }));
    await filled();
    await screen.findByRole('alert');
    line = true;
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled(), { timeout: 4500 });
  });

  it('«Buchen» waits for the answer about what stands in the form now', async () => {
    const waiting: (() => void)[] = [];
    const answers = canned();
    const slow: Transport = async (action, input) => {
      const entry = answers[action];
      const r = entry === undefined ? { status: 404, body: { ok: false as const, error: 'unknown_action' } } : typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
      if (action === 'preview_cash_takings' && (input as { tenders: { amountMinor: number }[] }).tenders[0]!.amountMinor === 2000) await new Promise<void>((go) => waiting.push(go));
      return r;
    };
    renderTab({}, {}, slow);
    await userEvent.click(await screen.findByRole('button', { name: T.add }));
    const gross = screen.getByLabelText(T.grossFor.replace('{rate}', '8.1 %'));
    const cash = screen.getByLabelText(T.amountFor.replace('{tender}', T.tender.cash));
    await userEvent.type(gross, '10');
    await userEvent.type(cash, '10');
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
    fireEvent.change(gross, { target: { value: '20' } });
    fireEvent.change(cash, { target: { value: '20' } });
    await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: T.post })).toBeDisabled();
    waiting.forEach((go) => go());
    await waitFor(() => expect(screen.getByRole('button', { name: T.post })).toBeEnabled());
  });

  it('sells a value voucher through sell_voucher', async () => {
    const calls = renderTab(canned({ sell_voucher: ok({ voucher: { id: 'voucher_1' }, entryId: 'entry_9' }) }));
    await userEvent.click(await screen.findByRole('button', { name: T.voucher.sell }));
    await userEvent.type(screen.getByLabelText(T.voucher.number), 'G-0042');
    await userEvent.type(screen.getByLabelText(T.voucher.amount), '50');
    await userEvent.click(screen.getByRole('button', { name: T.voucher.sellButton }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'sell_voucher').length).toBe(1));
    const sent = calls.find((c) => c.action === 'sell_voucher')?.input as Record<string, unknown>;
    expect([sent['number'], sent['amountMinor'], sent['kind'], sent['tender']]).toEqual(['G-0042', 5000, 'value', 'cash']);
  });

  it('an empty book says so', async () => {
    renderTab(canned({ list_cash_takings: ok({ takings: [] }), cash_takings_day_report: ok({ days: 0, grossMinor: 0, byRate: [], byTender: [] }) }));
    expect(await screen.findByText(T.empty)).toBeTruthy();
  });
});
