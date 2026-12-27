/** The box «Preise» of the first page: what it says when a read is refused, and what it leaves out. Invented data only. */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import { noteBookZone, setActiveBook } from '../../../../lib/bookDay';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import type { Item } from '../../model';
import { PriceFacts } from '../boxes';
import { useFigures } from '../figures/useFigures';
import { ItemRoom } from '../parts/ItemRoom';
import de from '../messages.de-CH.json';

type Input = Record<string, any>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const busy: RestResponse = { status: 503, body: { ok: false, error: 'store_busy', retryable: true } };
const rule = (id: string, who: Input = {}) => ({ id, origin: 'list_item', kind: 'price', who, where: {}, priceMinor: 150, currency: 'CHF', unit: null, minQtyMilli: null, from: null, to: null, state: 'live' });
const item = { id: 'it_1', unit: 'm', currency: 'CHF', status: 'active', defaultUnitPriceMinor: 150, stockType: 'stocked' } as unknown as Item;

/** `refused` answers that verb with «busy» while it stands in the set. */
function show(refused: Set<string>, rules = [rule('r1')]) {
  const transport: Transport = async (verb, input) => {
    if (refused.has(verb)) return busy;
    if (verb === 'price_rules_list') return ok({ rules, nextOffset: null });
    if (verb === 'get_item') return ok({ item, components: [] });
    if (verb === 'list_contacts') return ok({ contacts: [] });
    if (verb === 'item_unit_list') return ok({ stockUnit: 'm', units: [] });
    if (verb === 'price_sheet') return ok({ rows: [{ cells: (input as Input).columns.map(() => ({ priceMinor: 150, currency: 'CHF' })) }] });
    if (verb === 'inventory_valuation_preview') return ok({ items: [{ unitCostMinor: 77 }] });
    return ok({ profile: { baseCurrency: 'CHF' } });
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <ItemRoom id={item.id}>
              <Box />
            </ItemRoom>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
/** The box as the page draws it: with the item's one round of figures. */
function Box() {
  const figures = useFigures('ws_test', item.id, item, null, true);
  return <PriceFacts workspaceId="ws_test" item={item} baseCurrency="CHF" seesCosts figures={figures} />;
}
const table = () => screen.findByRole('table', { name: de.itemPage.sell.table });

beforeEach(() => {
  noteBookZone('ws_test', 'Europe/Zurich');
  setActiveBook('ws_test');
});

describe('the box «Preise»', () => {
  it('a price sheet that cannot be read is said, and asked again', async () => {
    const refused = new Set(['price_sheet']);
    show(refused);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    refused.clear();
    await userEvent.setup().click(screen.getByRole('button', { name: /Erneut/ }));
    expect((await table()).textContent).toContain('1.50');
  });
  it('a cost that cannot be read is said above the prices, and asked again', async () => {
    const refused = new Set(['inventory_valuation_preview']);
    show(refused);
    expect((await table()).textContent).toContain('1.50');
    expect(screen.getByRole('alert')).toBeInTheDocument();
    refused.clear();
    await userEvent.setup().click(screen.getByRole('button', { name: /Erneut/ }));
    expect(await screen.findByText('48.7 %')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('shows 40 payers and says how many it leaves out', async () => {
    show(new Set(), [rule('all'), ...Array.from({ length: 42 }, (_, i) => rule(`r${i}`, { contactId: `c${i}` }))]);
    // 43 payers: everybody and 42 customers.
    expect((await table()).querySelectorAll('tbody tr')).toHaveLength(40);
    expect(screen.getByText(de.itemPage.sell.more.replace('{count}', '3'))).toBeInTheDocument();
  });
});
