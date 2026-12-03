/**
 * D243 R03, the Kasse tab Tagesumsatz (layout A): the list with its row detail, the day report, the form with the
 * engine's live net and tax and the tender-sum check, and «Buchen». Synthetic data; copy read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { WorkspaceProvider } from '../../../app/workspace';
import Tagesumsatz from './index';
import { francsToMinor, payloadOf, tenderDifference } from './model';
import de from './messages.de-CH.json';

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
  day: '2026-03-02',
  dayTo: '2026-03-02',
  entryId: 'entry_1',
  entryStatus: 'posted',
  grossMinor: 15940,
  netMinor: 15000,
  taxMinor: 940,
  text: null,
  lines: [
    { taxCode: 'UST81', rateBp: 810, grossMinor: 10810, netMinor: 10000, taxMinor: 810 },
    { taxCode: 'UST26', rateBp: 260, grossMinor: 5130, netMinor: 5000, taxMinor: 130 },
  ],
  tenders: [
    { tender: 'cash', amountMinor: 10940, currency: 'CHF', foreignMinor: null, voucherNumber: null },
    { tender: 'card', amountMinor: 5000, currency: 'CHF', foreignMinor: null, voucherNumber: null },
  ],
};

const canned = (over: Canned = {}): Canned => ({
  list_cash_takings: ok({ takings: [DAY] }),
  cash_takings_day_report: ok({ days: 1, grossMinor: 15940, byRate: [{ taxCode: 'UST81', rateBp: 810, grossMinor: 10810, netMinor: 10000, taxMinor: 810 }], byTender: [{ tender: 'cash', currency: 'CHF', amountMinor: 10940 }] }),
  preview_cash_takings: (input) => {
    const lines = (input['lines'] as { grossMinor: number }[]).map((l) => ({ taxCode: 'UST81', rateBp: 810, grossMinor: l.grossMinor, netMinor: Math.round(l.grossMinor / 1.081), taxMinor: l.grossMinor - Math.round(l.grossMinor / 1.081) }));
    const gross = lines.reduce((s, l) => s + l.grossMinor, 0);
    const net = lines.reduce((s, l) => s + l.netMinor, 0);
    return ok({ lines, grossMinor: gross, netMinor: net, taxMinor: gross - net, warnings: [] });
  },
  post_cash_takings: ok({ takings: DAY, entryId: 'entry_2', warnings: [] }),
  ...over,
});

function renderTab(c: Canned) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  render(
    <TillClientProvider client={new TillClient(transport(c, calls))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Tagesumsatz />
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
  it('lists the booked days; a row opens in place with its lines and tenders', async () => {
    renderTab(canned());
    const row = (await screen.findAllByText('159.40', { exact: false }))[0] as HTMLElement;
    const tr = row.closest('tr') as HTMLElement;
    expect(within(tr).getByText(T.status.posted)).toBeTruthy();
    await userEvent.click(tr);
    // The shared list (layout A): the row's chevron carries aria-expanded.
    expect(within(tr).getByRole('button', { expanded: true })).toBeTruthy();
    expect(screen.getAllByText(/8\.1 %/).length).toBeGreaterThan(0);
  });

  it('an opened day names each VAT rate with its net and MWST, and repeats no tender the row already shows', async () => {
    renderTab(canned());
    const row = (await screen.findAllByText('159.40', { exact: false }))[0] as HTMLElement;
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
