/**
 * D243 R04, the Kasse tab «Verkauf»: a quick sale (lines, tender, given, change, receipt preview from the engine)
 * and the day's sales as a list with a row detail (reprint, refund, void with a reason). Synthetic data; copy read
 * through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { WorkspaceProvider } from '../../../app/workspace';
import { Verkauf, parseChf } from './index';
import de from './messages.de-CH.json';
import { cells, filterBy, sortBy } from '../tableTestKit';

const V = de.kasseVerkauf;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const SALE = {
  saleId: 'possale_1',
  kind: 'sale',
  training: false,
  receiptLabel: '0001',
  date: '2026-11-24',
  totalMinor: 9000,
  changeMinor: 1000,
  voidedBySaleId: null,
  lines: [{ lineId: 'posline_1', description: 'Schneidebrett Eiche', quantityMilli: 2000, amountMinor: 9000, taxCode: 'UST81', rateBp: 810, refundableQuantityMilli: 2000 }],
  tenders: [{ tender: 'cash', amountMinor: 10000 }],
};

function world(calls: { action: string; input: Record<string, unknown> }[], sales: unknown[] = [], first: (action: string) => RestResponse | null = () => null) {
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const own = first(action);
    if (own !== null) return own;
    if (action === 'pos_sales_list') return ok({ sales });
    if (action === 'get_company_profile') return ok({ profile: { baseCurrency: 'CHF' } });
    if (action === 'list_items') return ok({ items: [{ id: 'item_1', name: 'Holzlöffel-Set', defaultTaxCode: 'UST81' }] });
    if (action === 'pos_sale_post') return ok({ sale: SALE, receipt: { text: 'Quittung Nr. 0001\nTotal CHF 90.00\nMWST 8.1 % von 90.00: 6.74', print: 'ask' }, recipientOffer: false, warnings: [] });
    if (action === 'pos_receipt_reprint') return ok({ receipt: { text: '*** KOPIE 1 ***\nQuittung Nr. 0001' } });
    if (action === 'pos_sale_void') return ok({ sale: { ...SALE, kind: 'void' }, receipt: { text: 'Storno Nr. 0002' } });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Verkauf />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Kasse, Verkauf', () => {
  it('parses francs into Rappen', () => {
    expect(parseChf('45')).toBe(4500);
    expect(parseChf('12,5')).toBe(1250);
    expect(parseChf("1'200.05")).toBe(120005);
    expect(parseChf('x')).toBeNull();
  });

  it('a book kept in euros sells in euros: the total, the change, the sales of the day and their lines', async () => {
    const user = userEvent.setup();
    world([], [SALE], (action) => (action === 'get_company_profile' ? ok({ profile: { baseCurrency: 'EUR' } }) : null));
    // The shared list names the currency once, in the column's head.
    expect(await screen.findByRole('button', { name: new RegExp(`^${V.col.amount} EUR`) })).toBeInTheDocument();
    expect(screen.getByText('90.00')).toBeInTheDocument();
    await user.type(screen.getByLabelText(V.col.price), '45');
    await user.type(screen.getByLabelText(V.given), '50');
    expect(screen.getByText('EUR 45.00')).toBeInTheDocument();
    expect(screen.getByTestId('change')).toHaveTextContent('EUR 5.00');
    await user.click(screen.getByRole('button', { name: '0001' }));
    expect(screen.getByRole('region', { name: /0001/ })).toHaveTextContent('EUR 90.00');
    expect(document.body.textContent).not.toContain('CHF');
  });

  it('a sale sent again after a lost answer is the same sale; the next equal one is a new sale', async () => {
    const user = userEvent.setup();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    let lost = true;
    world(calls, [], (action) => {
      if (action !== 'pos_sale_post' || !lost) return null;
      lost = false;
      return { status: 0, body: { ok: false, error: 'transport_error' } };
    });
    const line = async () => {
      await user.type(screen.getByRole('textbox', { name: V.col.what }), 'Schneidebrett Eiche');
      await user.type(screen.getByRole('textbox', { name: V.col.price }), '45');
    };
    await line();
    await user.click(screen.getByRole('button', { name: V.sell }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: V.sell }));
    await screen.findByLabelText(V.receipt);
    await line();
    await user.click(screen.getByRole('button', { name: V.sell }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'pos_sale_post')).toHaveLength(3));
    const keys = calls.filter((c) => c.action === 'pos_sale_post').map((c) => c.input['idempotencyKey']);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('a lost sale keeps its key over a reprint, and an edited one is a new sale', async () => {
    const user = userEvent.setup();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    world(calls, [SALE], (action) => (action === 'pos_sale_post' ? { status: 422, body: { ok: false, error: 'transport_error' } } : null));
    await user.type(screen.getByRole('textbox', { name: V.col.what }), 'Schneidebrett Eiche');
    await user.type(screen.getByRole('textbox', { name: V.col.price }), '45');
    const sell = async (n: number) => {
      await user.click(screen.getByRole('button', { name: V.sell }));
      await waitFor(() => expect(calls.filter((c) => c.action === 'pos_sale_post')).toHaveLength(n));
      return calls.filter((c) => c.action === 'pos_sale_post').at(-1)?.input['idempotencyKey'];
    };
    const first = await sell(1);
    await user.click(await screen.findByRole('button', { name: /0001/ }));
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${V.reprint}`) }));
    await waitFor(() => expect(calls.some((c) => c.action === 'pos_receipt_reprint')).toBe(true));
    expect(await sell(2)).toBe(first);
    const price = screen.getByRole('textbox', { name: V.col.price });
    await user.clear(price);
    await user.type(price, '45');
    expect(await sell(3)).not.toBe(first);
  });

  it('a sale: the total and the change before, the engine receipt after', async () => {
    const user = userEvent.setup();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    world(calls);
    await user.type(screen.getByRole('textbox', { name: V.col.what }), 'Schneidebrett Eiche');
    const qty = screen.getByRole('textbox', { name: V.col.qty });
    await user.clear(qty);
    await user.type(qty, '2');
    await user.type(screen.getByRole('textbox', { name: V.col.price }), '45');
    expect(screen.getByText(/90\.00/)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: V.given }), '100');
    expect(screen.getByTestId('change')).toHaveTextContent('10.00');
    await user.click(screen.getByRole('button', { name: V.sell }));
    expect(await screen.findByLabelText(V.receipt)).toHaveTextContent('MWST 8.1 %');
    const post = calls.find((c) => c.action === 'pos_sale_post');
    expect(post?.input['lines']).toEqual([{ description: 'Schneidebrett Eiche', quantity: 2, unitPriceMinor: 4500 }]);
    expect(post?.input['tenders']).toEqual([{ tender: 'cash', amountMinor: 10000 }]);
  });

  it('the day list sorts by value and filters by kind; refunds stand below zero', async () => {
    window.localStorage.clear();
    const sale = (id: string, label: string, totalMinor: number, kind = 'sale') => ({ ...SALE, saleId: id, receiptLabel: label, totalMinor, kind });
    world([], [sale('a', '0001', 100_000), sale('b', '0002', 9_000, 'refund'), sale('c', '0003', 20_000)]);
    await screen.findByRole('button', { name: '0001' });
    expect(cells('amount')).toEqual(["1'000.00", '-90.00', '200.00']);
    expect(screen.getByRole('button', { name: new RegExp(`^${V.col.amount} CHF`) })).toBeInTheDocument();
    await sortBy(new RegExp(`^${V.col.amount} CHF`));
    expect(["-90.00,200.00,1'000.00", "1'000.00,200.00,-90.00"]).toContain(cells('amount').join());
    await filterBy(V.col.kind, V.kind.refund);
    expect(cells('no')).toEqual(['0002']);
    window.localStorage.clear();
  });

  it('the day list opens a row; reprint shows the copy; a void needs a reason', async () => {
    const user = userEvent.setup();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    world(calls, [SALE]);
    await user.click(await screen.findByRole('button', { name: '0001' }));
    await user.click(screen.getByRole('button', { name: new RegExp(V.reprint) }));
    expect(await screen.findByText(/KOPIE 1/)).toBeInTheDocument();
    const voidButton = screen.getByRole('button', { name: new RegExp(`^${V.void}`) });
    expect(voidButton).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: V.voidReason }), 'falsch getippt');
    await user.click(voidButton);
    await waitFor(() => expect(calls.some((c) => c.action === 'pos_sale_void' && c.input['reason'] === 'falsch getippt')).toBe(true));
  });
});
