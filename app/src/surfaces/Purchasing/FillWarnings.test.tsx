/**
 * US-D00.14a (A13): the three purchase verbs that skip an item's value say so on the screen that called them, in both
 * languages. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Purchasing from './index';
import de from './messages.de-CH.json';
import en from './messages.en.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const ACCOUNT = { code: 'item_expense_account_skipped', position: 1, itemId: 'item_1', accountId: 'acc_x', accountNumber: '4400', reason: 'archived' };
const CODE = { code: 'item_tax_code_skipped', position: 1, itemId: 'item_1', taxCode: 'VST-M26', day: '2026-07-16', reason: 'not_valid_on_date' };
const OTHER = { code: 'blanket_overrun', position: 1 };

function mount(over: Record<string, RestResponse>, status = 'draft') {
  const po = { id: 'po_1', number: 'BE-2026-0001', supplierContactId: 'contact_1', status, revision: 1, currency: 'CHF', totalRappen: 1000, orderDate: '2026-07-16', expectedOn: null, note: null };
  const canned: Record<string, RestResponse> = {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'post'] }),
    po_list: ok({ pos: [po] }),
    po_get: ok({ po, lines: [{ id: 'pl_1', itemId: 'item_1', description: 'Rohstoff', qty: 1, qtyMilli: 1000, unitPriceRappen: 1000, unitPriceMicro: 10_000_000, priceUnit: 1, lineTotalRappen: 1000, taxCode: 'VST-M', receivedQty: 0, billedQty: 0, openQty: 1 }], receipts: [], matches: [] }),
    po_open_lines: ok({ lines: [] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster Lieferant GmbH', partyRole: 'vendor' }] }),
    list_items: ok({ items: [{ id: 'item_1', name: 'Rohstoff' }] }),
    stock_on_hand: ok({ locations: [] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, formLine: '400', label: 'Vorsteuer Material', active: true }] }),
    po_line_suggest: ok({ unitPriceMicro: null, priceCurrency: null, priceSource: null, taxCode: 'VST-M' }),
    po_upsert: ok({ poId: 'po_1' }),
    ...over,
  };
  render(
    <TillClientProvider client={new TillClient(async (action) => canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } })}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Purchasing />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return canned;
}

const ACCOUNT_TEXT = 'Position 1: Konto 4400 nicht übernommen (archiviert)';
const CODE_TEXT = 'Position 1: MWST-Code VST-M26 nicht übernommen (an diesem Datum nicht gültig)';

describe('what an item could not give a purchase line (US-D00.14a)', () => {
  it('po_line_suggest: the order form says it under the line, and forgets it with the item', async () => {
    const user = userEvent.setup();
    const canned = mount({ po_line_suggest: ok({ unitPriceMicro: null, priceCurrency: null, priceSource: null, taxCode: 'VST-M', warnings: [CODE] }) });
    await user.click(await screen.findByRole('button', { name: de.po.action.new }));
    const form = await screen.findByRole('form', { name: de.po.action.new });
    await user.click(within(form).getAllByRole('combobox', { name: de.po.field.supplier })[0]!);
    await user.click(await screen.findByRole('option', { name: 'Muster Lieferant GmbH' }));
    await user.click(within(form).getByRole('combobox', { name: de.po.field.item }));
    await user.click(await screen.findByRole('option', { name: 'Rohstoff' }));
    expect(await within(form).findByText(CODE_TEXT)).toBeInTheDocument();
    canned.po_line_suggest = ok({ taxCode: 'VST-M' });
    await user.click(within(form).getByRole('combobox', { name: de.po.field.item }));
    await user.click(await screen.findByRole('option', { name: de.po.d236.field.freeText }));
    expect(within(form).queryByText(CODE_TEXT)).not.toBeInTheDocument();
  });

  it('po_upsert: the saved order says what was skipped or reset, and leaves out the codes of others', async () => {
    const user = userEvent.setup();
    const reset = { code: 'line_tax_code_reset', position: 2, itemId: 'item_1', taxCode: 'none', previous: ['VST-M'], reason: 'line_match_ambiguous' };
    const account = { code: 'line_expense_account_reset', position: 2, itemId: 'item_1', accountId: 'acc_y', accountNumber: '6500', previous: ['4400'], reason: 'line_match_ambiguous' };
    mount({ po_upsert: ok({ poId: 'po_1', warnings: [ACCOUNT, OTHER, reset, account] }) });
    await user.click(await screen.findByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    await user.click(await screen.findByRole('button', { name: de.po.action.save }));
    const first = await screen.findByText(ACCOUNT_TEXT);
    const list = first.closest('ul') as HTMLElement;
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([ACCOUNT_TEXT, `Position 2: MWST-Code neu ${de.po.d236.field.noVat}`, 'Position 2: Aufwandkonto neu 6500']);
  });

  it('po_upsert: a typed price that cannot teach the price list is said once, for the first line (C-7)', async () => {
    const user = userEvent.setup();
    mount({ po_upsert: ok({ poId: 'po_1', warnings: [{ code: 'price_is_tills_own', position: 2, itemId: 'item_1', enterWith: 'supplier_price_upsert' }, { code: 'price_is_agreed', position: 3, itemId: 'item_1' }, { code: 'price_without_item', position: 4, itemId: null }] }) });
    await user.click(await screen.findByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    await user.click(await screen.findByRole('button', { name: de.po.action.save }));
    const said = await screen.findByText(de.po.fill.priceIsTillsOwn.replace('{n}', '2'));
    expect(within(said.closest('ul') as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
  });

  it('po_bill_draft: the order says what the drafted bill did not take', async () => {
    const user = userEvent.setup();
    mount({ po_bill_draft: ok({ bills: [{ vendorBillId: 'vb_1' }], warnings: [{ ...ACCOUNT, code: 'line_expense_account_skipped' }] }) }, 'sent');
    await user.click(await screen.findByText('BE-2026-0001'));
    const bills = await screen.findByTestId('po-bills');
    await user.click(within(bills).getByRole('button'));
    expect(await within(bills).findByText(ACCOUNT_TEXT)).toBeInTheDocument();
  });

  it('both languages carry the same words for the same reasons', () => {
    expect(Object.keys(en.po.fill)).toEqual(Object.keys(de.po.fill));
    expect(Object.keys(en.po.fill.reason)).toEqual(Object.keys(de.po.fill.reason));
  });
});
