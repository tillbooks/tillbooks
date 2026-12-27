/** The item list through a change of company: what one company does not show stands again in the other. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';

import { PREF_DEFS } from '../../../../src/core/customization/prefDefs/index.js';
import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { ItemsSurface } from './index';

const LIST = 'items.list_columns';
const ALL = ['read_books', 'read_sales', 'read_master_data', 'manage_master_data'];
const NO_SALES = ALL.filter((right) => right !== 'read_sales');
const NO_BOOKS = ALL.filter((right) => right !== 'read_books');

let go: (company: string) => void;
function Go() {
  go = useWorkspace().setWorkspaceId as (company: string) => void;
  return null;
}

/** `there`: this person's rights in the second company; in the first they hold all. */
function open(person: Record<string, unknown>, there: readonly string[], first = 'ws_a') {
  const client = new TillClient((async (verb: string, input: { workspaceId?: string; key: string; value: unknown }) => {
    const company = input.workspaceId;
    const rights = company === 'ws_b' ? there : ALL;
    const ok = (body: object) => ({ status: 200, body: { ok: true, ...body } });
    const things = ['1', '2'].map((n) => `${company}-${n}`);
    await new Promise((done) => setTimeout(done, 1));
    switch (verb) {
      case 'whoami':
        return ok({ actor: 'user:test', capabilities: rights });
      case 'prefs_list':
        return ok({ prefs: PREF_DEFS.map((def) => ({ ...def, value: structuredClone(person[def.key] ?? def.default), isDefault: !(def.key in person) })) });
      case 'prefs_set':
        person[input.key] = structuredClone(input.value);
        return ok({ key: input.key, value: input.value, isDefault: false });
      case 'list_items':
        return ok({ items: things.map((id) => ({ id, name: `Ding ${id}`, sku: `S-${id}`, unit: 'piece', categoryId: 'c1', trackStock: false, defaultUnitPriceMinor: 1000, currency: 'CHF', defaultTaxCode: 'V81', archived: false })) });
      case 'list_accounts':
        return ok({ accounts: listAccountsFixture.accounts });
      case 'vat_codes':
        return ok({ taxCodes: [{ code: 'V81', label: '8.1% Normalsatz', rateBp: 810 }] });
      case 'item_categories_list':
        return ok({ categories: [{ id: 'c1', name: 'Kabel', parentId: null, sort: 1 }] });
      case 'list_saved_views':
        return ok({ savedViews: [] });
      case 'get_company_profile':
        return ok({ profile: { baseCurrency: 'CHF' } });
      case 'stock_on_hand':
        return ok({ rows: [] });
      case 'item_sales_summary': {
        if (!rights.includes('read_sales')) return { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_sales' } };
        const costsVisible = rights.includes('read_books');
        return ok({ costsVisible, items: things.map((itemId) => ({ itemId, quantityMilli: 2000, byCurrency: [{ currency: 'CHF', netMinor: 2000, marginBp: costsVisible ? 4000 : null }] })) });
      }
      default:
        return { status: 404, body: { ok: false, error: 'unknown_action' } };
    }
  }) as never);
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId={first}>
          <Go />
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={['/items']}>
              <PrefsProvider>
                <Routes>
                  <Route path="/items/*" element={<ItemsSurface />} />
                </Routes>
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const head = (name: string) => screen.queryByRole('columnheader', { name: new RegExp(`^${name}`) });
const row = (company: string) => screen.findByText(`Ding ${company}-1`);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetPrefsModuleForTests();
});

it.each([
  ['Umsatz', ['sku', 'turnover', 'price'], NO_SALES],
  ['Marge', ['sku', 'margin', 'price'], NO_BOOKS],
])('«%s» chosen, the second company does not show it: back in the first it stands again', async (name, columns, there) => {
  open({ [LIST]: columns }, there);
  await row('ws_a');
  await vi.waitFor(() => expect(head(name)).not.toBeNull());
  act(() => go('ws_b'));
  await row('ws_b');
  await vi.waitFor(() => expect(head(name)).toBeNull());
  act(() => go('ws_a'));
  await row('ws_a');
  await vi.waitFor(() => expect(head(name)).not.toBeNull());
}, 20_000);

it('opened in the company without the margin, then the other one: the margin shows', async () => {
  open({ [LIST]: ['sku', 'margin', 'price'] }, NO_BOOKS, 'ws_b');
  await row('ws_b');
  act(() => go('ws_a'));
  await row('ws_a');
  await vi.waitFor(() => expect(head('Marge')).not.toBeNull());
}, 20_000);

it('after a change of company a column added by «+» shows', async () => {
  open({}, ALL);
  await row('ws_a');
  act(() => go('ws_b'));
  await row('ws_b');
  await userEvent.click(await screen.findByRole('button', { name: 'Spalte einblenden' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Menge' }));
  await vi.waitFor(() => expect(head('Menge')).not.toBeNull());
}, 20_000);
