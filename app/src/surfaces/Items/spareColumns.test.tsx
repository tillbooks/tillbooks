/** Which columns of the item list may leave a row, by where the row leads. SYNTHETIC BY CONSTRUCTION. */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import type { ItemForm } from './ItemEditor';
import { ItemsSurface } from './index';
// The engine's own list_accounts answer for the shipped chart (pinned by test/accounts/studio-list-accounts-fixture.test.mjs).
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { spareItemColumns, type ItemPlace } from './spareColumns';
import { seededPrefs } from './testPrefs';

const form = (hidden: readonly string[] = []): ItemForm =>
  ({ groups: ['basics', 'category', 'sales', 'figures'].map((key) => ({ key, label: { en: key, 'de-CH': key }, hiddenBy: hidden.includes(key) ? 'workspace' : null, personMayHide: true, fields: [] })) }) as unknown as ItemForm;
const PLACE: ItemPlace = { form: form(), mine: [], mayWrite: true, recordOpen: 'page', pageLayout: 'workspace' };
const spare = (over: Partial<ItemPlace>) => [...spareItemColumns({ ...PLACE, ...over })].join(' ');
const ALL = 'category unit quantity turnover margin';

describe('the columns the opened item shows too', () => {
  it.each<[string, Partial<ItemPlace>, string]>([
    ['the work surface', {}, ALL],
    ['the work surface, for a reader', { mayWrite: false }, ALL],
    ['the form', { pageLayout: 'classic' }, ALL],
    ['the form, for a reader: name, number, price and the category', { mayWrite: false, pageLayout: 'classic' }, 'category'],
    ['the sheet: no figures', { recordOpen: 'sheet' }, 'category unit'],
    ['a reader has no sheet', { recordOpen: 'sheet', mayWrite: false }, ALL],
    ['the form not read', { form: null }, ''],
    ['the company hides the figures', { form: form(['figures']) }, 'category unit'],
    ['the company hides the category', { form: form(['category']) }, 'unit quantity turnover margin'],
    ['the person hides «Verkauf»', { mine: ['sales'] }, 'category quantity turnover margin'],
  ])('%s', (_, over, expected) => expect(spare(over)).toBe(expected));
});

const COLUMNS = ['sku', 'category', 'unit', 'stock', 'margin', 'quantity', 'turnover', 'price', 'tax_code'];
const item = { id: 'i1', name: 'Leuchte Aare', sku: 'L-1', kind: 'product', defaultUnitPriceMinor: 14800, currency: 'CHF', defaultTaxCode: 'UST81', unit: 'piece', categoryId: 'c1', status: 'active', archived: false, trackStock: true };

/** Every column on: the ones the gear shows without a pin. */
async function free(over: { mayWrite?: boolean; prefs?: Record<string, string | string[]> } = {}): Promise<string[]> {
  const answers: Record<string, Record<string, unknown>> = {
    list_items: { items: [item] },
    list_accounts: { accounts: listAccountsFixture.accounts },
    vat_codes: { taxCodes: [{ code: 'UST81', label: 'Umsatzsteuer 8.1%', rateBp: 810 }] },
    get_company_profile: { profile: { baseCurrency: 'CHF' } },
    item_categories_list: { categories: [{ id: 'c1', name: 'Leuchten' }] },
    item_sales_summary: { costsVisible: true, items: [{ itemId: 'i1', quantityMilli: 2000, lines: 1, byCurrency: [{ currency: 'CHF', netMinor: 29600, costedNetMinor: 29600, costMinor: 20000, marginMinor: 9600, marginBp: 3240, uncostedLines: 0 }] }] },
    stock_on_hand: { rows: [{ itemId: 'i1', locationName: 'Lager', onHand: 4 }], locations: [], items: [] },
    forms_get: { form: form() },
  };
  const client = new TillClient(async (action) => (answers[action] === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : { status: 200, body: { ok: true, ...answers[action] } }));
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: (c: string) => over.mayWrite !== false || c !== 'manage_master_data' }}>
            <MemoryRouter initialEntries={['/items']}>
              <PrefsProvider store={seededPrefs({ 'items.list_columns': COLUMNS, ...over.prefs })}>
                <Routes><Route path="/items/*" element={<ItemsSurface />} /></Routes>
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await screen.findByRole('table');
  await screen.findByRole('columnheader', { name: /Umsatz/ });
  await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  const pins = await screen.findAllByRole('button', { name: /^Immer zeigen: / });
  expect(pins).toHaveLength(COLUMNS.length + 1);
  return pins.filter((p) => p.getAttribute('aria-pressed') === 'false').map((p) => p.closest('[data-column]')?.getAttribute('data-column') ?? '');
}

describe('on the item list', () => {
  it('these and no others may leave', async () => {
    expect((await free()).sort()).toEqual(['category', 'margin', 'quantity', 'turnover', 'unit']);
  });
  it('for a reader whose item page is the form, the category alone', async () => {
    expect(await free({ mayWrite: false, prefs: { 'items.page_layout': 'classic' } })).toEqual(['category']);
  });
  it('where a row opens the sheet, no figure', async () => {
    expect((await free({ prefs: { 'items.record_open': 'sheet' } })).sort()).toEqual(['category', 'unit']);
  });
});
