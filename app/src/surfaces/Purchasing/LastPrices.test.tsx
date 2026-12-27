/** D352 (US-D02.86): the last prices, one press beside the price field, there to read. */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { LastPrices, type LineUnit } from './LastPrices';
import Purchasing from './index';
import de from './messages.de-CH.json';

type Call = { action: string; input: Record<string, unknown> };
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const L = de.po.lastPrices;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const row = (more: Record<string, unknown> = {}) => ({ poId: 'po_1', number: 'BE-2026-0007', day: '2026-12-16', supplierContactId: 'c_1', supplierName: 'Beispiel Metall AG', currency: 'CHF', mainQtyMilli: 10000, unitPriceMicro: 1_200_000, ...more });
const ANSWER = { itemId: 'i_1', purchaseFactor: 1, here: [row()], elsewhere: [row({ poId: 'po_2', supplierName: 'Beispiel Draht AG', unitPriceMicro: 1_050_000 }), row({ poId: 'po_3', supplierName: 'Muster Export GmbH', currency: 'EUR', unitPriceMicro: 990_000 })] };

function mount(node: ReactNode, c: Canned): Call[] {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>{node}</MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

const line = (unit: LineUnit = {}) => <LastPrices workspaceId="ws_test" itemId="i_1" supplierId="c_1" unit={unit} mainUnit="Stück" />;
const press = async () => userEvent.click(screen.getByRole('button', { name: L.title }));

describe('D352: the last prices beside the price field', () => {
  it('reads on the press and shows this supplier and the others, each price in its currency', async () => {
    const calls = mount(line(), { po_last_prices: ok(ANSWER) });
    expect(calls.some((c) => c.action === 'po_last_prices')).toBe(false);
    await press();
    const here = await screen.findByRole('region', { name: L.here });
    expect(calls.find((c) => c.action === 'po_last_prices')?.input).toMatchObject({ itemId: 'i_1', supplierContactId: 'c_1', purchaseFactor: 1 });
    expect(here).toHaveTextContent(/16\.12\.2026.*BE-2026-0007.*10 ×.*CHF 1\.20/);
    const others = screen.getByRole('region', { name: L.elsewhere });
    expect(within(others).getByText('CHF 1.05')).toBeInTheDocument();
    expect(within(others).getByText('EUR 0.99')).toBeInTheDocument();
    // The title says what the prices are per, the item's own unit too. There to read: nothing in it changes the line.
    expect(within(screen.getByRole('dialog', { name: L.titlePer.replace('{unit}', 'Stück') })).queryAllByRole('button')).toHaveLength(0);
  });

  it('asks and counts per the unit being typed, and says when there is nothing', async () => {
    const calls = mount(line({ purchaseUnit: 'Karton', purchaseFactor: 12 }), { po_last_prices: ok({ ...ANSWER, here: [row({ mainQtyMilli: 24000, unitPriceMicro: 12_600_000 })], elsewhere: [] }) });
    await press();
    expect(await screen.findByText('2 ×')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: L.titlePer.replace('{unit}', 'Karton') })).toBeInTheDocument();
    expect(calls.find((c) => c.action === 'po_last_prices')?.input.purchaseFactor).toBe(12);
  });

  it('says when it was never ordered; Escape closes and gives the focus back', async () => {
    mount(line(), { po_last_prices: ok({ ...ANSWER, here: [], elsewhere: [] }) });
    await press();
    expect(await screen.findByText(L.none)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: L.title })).toHaveFocus();
  });

  const form = async (shown: number, extra: Canned = {}) => {
    const calls = mount(<Purchasing />, {
      whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data'] }),
      po_list: ok({ pos: [] }),
      list_contacts: ok({ contacts: [{ id: 'c_1', name: 'Beispiel Metall AG', partyRole: 'vendor' }] }),
      list_items: ok({ items: [{ id: 'i_1', name: 'Winkel 40' }] }),
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.last_prices_shown' ? shown : input.key === 'purchasing.purchase_units' ? true : 'off' } }),
      po_last_prices: ok(ANSWER),
      po_line_suggest: ok({ unitPriceMicro: null }),
      po_upsert: ok({ poId: 'po_9' }),
      ...extra,
    });
    await userEvent.click((await screen.findAllByRole('button', { name: de.po.action.new }))[0] as HTMLElement);
    for (const [field, option] of [[de.po.field.supplier, 'Beispiel Metall AG'], [de.po.field.item, 'Winkel 40']]) {
      await userEvent.click(await screen.findByRole('combobox', { name: field }));
      await userEvent.click(await screen.findByRole('option', { name: option }));
    }
    return calls;
  };
  const field = (name: string) => screen.getByRole('textbox', { name });

  it('the order form offers it only when the setting says how many', async () => {
    await form(0);
    expect(screen.queryByRole('button', { name: L.title })).toBeNull();
  });

  it('inside the order form: Escape and Shift with Tab close the card alone, and the typed price stays', async () => {
    await form(5);
    await userEvent.type(field(de.po.field.price), '9.99');
    for (const key of ['{Escape}', '{Shift>}{Tab}{/Shift}']) {
      act(() => screen.getByRole('button', { name: L.title }).focus());
      await userEvent.keyboard('{Enter}');
      expect(await screen.findByRole('dialog', { name: L.title })).toHaveFocus();
      await screen.findByRole('region', { name: L.here });
      await userEvent.keyboard(key);
      expect(screen.queryByRole('dialog', { name: L.title })).toBeNull();
      expect(field(de.po.field.price)).toHaveValue('9.99');
      expect(screen.getByRole('button', { name: L.title })).toHaveFocus();
    }
  });

  // What is typed as unit and factor is what the card asks per, and what the line is saved with. A unit without its number is not saved at all.
  it.each([
    ['Karton', '12', 12],
    ['Karton', '12 ', 12],
    ['', '12', 1],
    ['Karton', '', null],
  ])('the unit «%s» and factor «%s» are asked as they are saved', async (unit, factor, asked) => {
    const calls = await form(5, { po_line_suggest: ok({ unitPriceMicro: 14_400_000, priceCurrency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 12 }) });
    await waitFor(() => expect(field(de.po.w3.field.purchaseFactor)).toHaveValue('12'));
    for (const [name, value] of [[de.po.w3.field.purchaseUnit, unit], [de.po.w3.field.purchaseFactor, factor]] as const) {
      await userEvent.clear(field(name));
      if (value !== '') await userEvent.type(field(name), value);
    }
    await userEvent.type(field(de.po.field.price), '9.99');
    await press();
    await screen.findByRole('region', { name: L.here });
    expect(calls.filter((c) => c.action === 'po_last_prices').at(-1)?.input.purchaseFactor).toBe(asked ?? 1);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: de.po.action.save }));
    if (asked === null) {
      expect(await screen.findByText(de.po.error.invalid_unit)).toBeInTheDocument();
      expect(calls.some((c) => c.action === 'po_upsert')).toBe(false);
      return;
    }
    await waitFor(() => expect(calls.some((c) => c.action === 'po_upsert')).toBe(true));
    expect((calls.find((c) => c.action === 'po_upsert')?.input.lines as Record<string, unknown>[])[0]?.purchaseFactor ?? 1).toBe(asked);
  });
});
