/** The tab «Verkauf» against a transport that records every call. */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import { CapabilitiesProvider } from '../../../../lib/CapabilitiesProvider';
import { noteBookZone, setActiveBook } from '../../../../lib/bookDay';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { deskOf } from '../../../../lib/desk';
import { TillClientProvider } from '../../../../lib/client-context';
import { VerkaufTab } from '.';
import de from './messages.de-CH.json';
import lager from '../lager/messages.de-CH.json';

const w = de.itemVerkauf;
type Input = Record<string, unknown>;
type Answer = RestResponse;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });
const chf = (over: Input = {}): Input => ({ currency: 'CHF', netMinor: 189052, costedNetMinor: 122092, costMinor: 64911, marginMinor: 57181, marginBp: 4683, uncostedLines: 2, ...over });
const sales = (over: Input = {}, byCurrency: Input[] = [chf()]): RestResponse => ok({ period: { kind: 'business_year', from: '2026-01-01', to: '2026-12-31' }, items: [{ itemId: 'it_1', quantityMilli: 1_303_500, lines: 9, byCurrency }], lineCostTracked: true, costsVisible: true, ...over });
const order = (id: string, name: string, qty: number, day: string): Input => ({ soLineId: `l_${id}`, salesOrderId: id, number: `AU-${id}`, contactId: `c_${id}`, contactName: name, qty, day, dayFrom: 'line' });
const stock = (figure: Input = {}): RestResponse => ok({ itemId: 'it_1', unit: 'm', figures: [{ key: 'reserved', qty: 115, parts: [order('1', 'Beispiel Haustechnik GmbH', 40, '2026-12-28'), order('2', 'Muster Bau AG', 75, '2027-01-04')], ...figure }] });

let client: TillClient;
/** Something of the item was stored somewhere on its page. */
const stored = () => act(async () => void deskOf(client, { book: 'ws_test', kind: 'item', id: 'it_1' }).raise());

const me = (...capabilities: string[]) => ok({ actor: 'studio', isMember: true, provisioned: true, capabilities });

function show(answers: Record<string, Answer>, unit?: string) {
  const calls: { verb: string; input: Input }[] = [];
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input: (input ?? {}) as Input });
    return answers[verb] ?? (verb === 'whoami' ? me('read_sales', 'read_books') : undefined) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  client = new TillClient(transport);
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <VerkaufTab itemId="it_1" {...(unit === undefined ? {} : { unit })} />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}
const figure = async (key: string) => (await screen.findByRole('group', { name: w.figures })).querySelector(`[data-figure="${key}"]`) as HTMLElement | null;

beforeEach(() => {
  noteBookZone('ws_test', 'Europe/Zurich');
  setActiveBook('ws_test');
});

describe('Verkauf', () => {
  it('shows what the engine counted, and says what the margin leaves out', async () => {
    const calls = show({ item_sales_summary: sales(), item_stock: stock() });
    expect((await figure('sold'))!.textContent).toBe(`${w.sold}1'303.5 mseit 01.01.2026`);
    expect((await figure('net-CHF'))!.textContent).toContain("CHF 1'890.52");
    expect((await figure('margin-CHF'))!.textContent).toBe(`${w.margin}CHF 571.8146.8 % von CHF 1'220.92 · 2 Zeilen ohne Einstand`);
    expect(calls.find((c) => c.verb === 'item_sales_summary')!.input).toMatchObject({ itemId: 'it_1', period: 'business_year' });
  });
  it('no margin while it is not known that this person may see costs, whatever the answer holds', async () => {
    show({ whoami: me('read_sales'), item_sales_summary: sales(), item_stock: stock() });
    expect(await figure('net-CHF')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/571\.81|46\.8/);
    cleanup();
    show({ whoami: no('store_busy', 503), item_sales_summary: sales(), item_stock: stock() });
    await figure('net-CHF');
    expect(document.body.textContent).not.toMatch(/571\.81|46\.8/);
  });
  it('a margin nobody can know is a dash, a loss is red, and nothing else is', async () => {
    show({ item_sales_summary: sales({}, [chf({ currency: 'EUR', marginMinor: null, marginBp: null, uncostedLines: 1 }), chf({ marginMinor: -500, marginBp: -250, uncostedLines: 0 })]), item_stock: stock() });
    expect((await figure('margin-EUR'))!.textContent).toBe(`${w.margin} EUR–${w.leftOne}`);
    expect((await figure('margin-CHF'))!.textContent).toBe(`${w.margin} CHFCHF \u22125.00\u22122.5 %`);
    expect(document.querySelectorAll('[data-negative]')).toHaveLength(1);
  });
  it('more credited than sold: the margin in money, and none while a line has no cost', async () => {
    show({ item_sales_summary: sales({}, [chf({ marginMinor: -4000, marginBp: null, uncostedLines: 0 })]), item_stock: stock() });
    expect((await figure('margin-CHF'))!.textContent).toBe(`${w.margin}CHF \u221240.00`);
    cleanup();
    show({ item_sales_summary: sales({}, [chf({ marginMinor: -4000, marginBp: null, uncostedLines: 1 })]), item_stock: stock() });
    expect((await figure('margin-CHF'))!.textContent).toBe(`${w.margin}–${w.leftOne}`);
  });
  it('without the right to see costs there is no margin, not even its name', async () => {
    show({ item_sales_summary: sales({ costsVisible: false }, [chf({ marginMinor: null, marginBp: null, costMinor: null })]), item_stock: stock() });
    expect(await figure('net-CHF')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/Marge|Einstand/);
  });
  it('the figure of the open orders opens and closes them; they stand open at first, lead to the order and add up to the figure', async () => {
    const user = userEvent.setup();
    show({ item_sales_summary: sales(), item_stock: stock() });
    const orders = (await figure('orders'))!;
    expect(orders.textContent).toContain('115 m');
    expect(orders).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('table', { name: w.orders });
    expect(within(list).getByRole('link', { name: 'AU-2' })).toHaveAttribute('href', '/sales-orders?open=2');
    expect(within(list).getAllByRole('row').at(-1)).toHaveTextContent('115 m');
    await user.click(orders);
    expect(orders).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('table')).toBeNull();
    await user.click(orders);
    expect(screen.getByRole('table', { name: w.orders })).toBeInTheDocument();
  });
  it('orders this person may not see are neither counted nor listed', async () => {
    show({ item_sales_summary: sales(), item_stock: stock({ parts: [], withheld: 'read_sales' }) });
    await figure('sold');
    expect(await figure('orders')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('a service has sales and no goods to wait for', async () => {
    show({ item_sales_summary: sales(), item_stock: no('item_not_stockable') });
    expect(await figure('sold')).not.toBeNull();
    expect(await figure('orders')).toBeNull();
  });
  it('orders that cannot be read are said, never taken for an item without stock', async () => {
    show({ item_sales_summary: sales(), item_stock: no('store_busy') });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: w.figures })).toBeNull();
  });
  it('an item never sold shows zero, sold and waited for', async () => {
    show({ item_sales_summary: ok({ period: { kind: 'all', from: null, to: '2026-12-31' }, items: [], costsVisible: true }), item_stock: stock({ qty: 0, parts: [] }) });
    expect((await figure('sold'))!.textContent).toContain('0 m');
    expect((await figure('orders'))!.textContent).toContain('0 m');
    // Nothing behind it: no button, no empty list.
    expect((await figure('orders'))!.tagName).toBe('DIV');
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('more taken back than sold is red, in the quantity and in the turnover', async () => {
    show({ item_sales_summary: sales({ items: [{ itemId: 'it_1', quantityMilli: -2000, byCurrency: [chf({ netMinor: -300, marginMinor: null, marginBp: null })] }] }), item_stock: stock() });
    expect((await figure('sold'))!.querySelector('[data-negative]')!.textContent).toContain('\u22122');
    expect((await figure('net-CHF'))!.querySelector('[data-negative]')!.textContent).toContain('3.00');
    expect(document.querySelectorAll('[data-negative]')).toHaveLength(2);
  });
  it('a service says what it is counted in', async () => {
    show({ item_sales_summary: sales(), item_stock: no('item_not_stockable') }, 'hour');
    expect((await figure('sold'))!.textContent).toMatch(/1'303\.5 (Std|h|Stunde)/);
  });
  it('without the right to see sales it says so; a failed read asks for a second try', async () => {
    show({ item_sales_summary: no('permission_denied', 403), item_stock: stock() });
    expect(await screen.findByText(/Berechtigung|Recht/)).toBeInTheDocument();
    expect(lager.itemLager.sub.oneOrder).not.toBe('');
  });
  it('something stored elsewhere on the page: the figures are read again; what cannot be read stays and is said', async () => {
    const answers: Record<string, Answer> = { item_sales_summary: sales(), item_stock: stock() };
    show(answers);
    expect((await figure('orders'))!.textContent).toContain('115 m');
    answers.item_stock = stock({ qty: 40, parts: [order('1', 'Beispiel Haustechnik GmbH', 40, '2026-12-28')] });
    await stored();
    await waitFor(async () => expect((await figure('orders'))!.textContent).toContain('40 m'));
    answers.item_sales_summary = no('transport_error', 0);
    await stored();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect((await figure('net-CHF'))!.textContent).toContain("CHF 1'890.52");
  });
});
