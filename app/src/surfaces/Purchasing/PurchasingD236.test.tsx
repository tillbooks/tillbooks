/**
 * D236 Einkauf, slice PO: the Bestellungen screen's new paths. A comma price reaches the engine as 12.50 (never 12),
 * a free-text line with its VAT code, the draft edit, the amendment instead of a draft revise, the match row's own
 * label and the refusal copy. Copy goes through the catalogue, never a literal typed here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Purchasing from './index';
import { upsertBodyOf } from './Purchasing';
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({ status, body: { ok: false, error, ...extra } });

function recordingTransport(canned: Canned, calls: { action: string; input: Record<string, unknown> }[]): Transport {
  return async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PO = (over: Record<string, unknown> = {}) => ({
  id: 'po_1', number: 'BE-2026-0001', supplierContactId: 'contact_1', status: 'draft', revision: 1, currency: 'CHF',
  totalRappen: 100000, netRappen: 100000, vatRappen: 8100, grossRappen: 108100, orderDate: '2026-11-20', expectedOn: null, note: 'Rampe 3',
  ...over,
});

const DETAIL = (po: Record<string, unknown>, matches: Record<string, unknown>[] = []) =>
  ok({
    po,
    lines: [{ id: 'pl_1', itemId: 'item_1', description: 'Rohstoff', qty: 10, qtyMilli: 10000, unitPriceRappen: 10000, unitPriceMicro: 100_000_000, priceUnit: 1, lineTotalRappen: 100000, taxCode: 'VST-M', receivedQty: 0, billedQty: 0, openQty: 10 }],
    receipts: [],
    matches,
  });

function canned(po = PO(), extra: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data'] }),
    po_list: ok({ pos: [po] }),
    po_get: DETAIL(po),
    po_open_lines: ok({ lines: [] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster Lieferant GmbH', partyRole: 'vendor' }, { id: 'contact_2', name: 'Kundin AG', partyRole: 'customer' }] }),
    list_items: ok({ items: [{ id: 'item_1', name: 'Rohstoff' }] }),
    stock_on_hand: ok({ locations: [] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 0, formLine: '400', label: 'Vorsteuer Material', active: true }, { code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatzsteuer', active: true }] }),
    po_line_suggest: ok({ unitPriceMicro: 9_000_000, priceCurrency: 'CHF', priceSource: 'item_cost', taxCode: 'VST-M' }),
    po_upsert: ok({ poId: 'po_1' }),
    ...extra,
  };
}

function mount(c: Canned, calls: { action: string; input: Record<string, unknown> }[] = []) {
  render(
    <TillClientProvider client={new TillClient(recordingTransport(c, calls))}>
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
  return calls;
}

describe('upsertBodyOf (ek-line-comma, ek-line-free, ek-line-decimal)', () => {
  const base = { poId: null, supplierId: 'c', currency: 'CHF', orderDate: null, expectedOn: null, note: '', deliverToText: '', locationId: '', incoterm: '', incotermPlace: '', shipVia: '', paymentTermsDays: '', headerText: '', footerText: '', kind: 'order', validFrom: null, validTo: null, blanketId: null, confirmBy: null, ownerId: '', deliverToKind: 'own', deliverToContactId: '', projectId: '' };
  it('reads a comma price as 12.50 in micro units, never 12', () => {
    const r = upsertBodyOf({ ...base, lines: [{ itemId: 'i', description: '', qty: '2,5', price: '12,50', priceUnit: '1', taxCode: 'VST-M', projectId: '', expectedOn: null, purchaseUnit: '', purchaseFactor: '', suggestedMicro: null, suggestedCurrency: null, suggestedSource: null }] });
    expect('body' in r && (r.body.lines as Record<string, unknown>[])[0]).toEqual({ qtyMilli: 2500, itemId: 'i', unitPriceMicro: 12_500_000, taxCode: 'VST-M' });
  });
  it('keeps a free-text line and refuses an unreadable price', () => {
    const free = upsertBodyOf({ ...base, lines: [{ itemId: '', description: 'Montage', qty: '1', price: '450', priceUnit: '1', taxCode: 'none', projectId: '', expectedOn: null, purchaseUnit: '', purchaseFactor: '', suggestedMicro: null, suggestedCurrency: null, suggestedSource: null }] });
    expect('body' in free && (free.body.lines as Record<string, unknown>[])[0]).toEqual({ qtyMilli: 1000, description: 'Montage', unitPriceMicro: 450_000_000, taxCode: 'none' });
    const bad = upsertBodyOf({ ...base, lines: [{ itemId: 'i', description: '', qty: '1', price: '12,50,1', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, purchaseUnit: '', purchaseFactor: '', suggestedMicro: null, suggestedCurrency: null, suggestedSource: null }] });
    expect(bad).toEqual({ bad: 'price' });
  });
  it('clears a note with null (ek-po-note)', () => {
    const r = upsertBodyOf({ ...base, poId: 'po_1', lines: [] });
    expect('body' in r && r.body.note).toBeNull();
  });
});

describe('Purchasing D236, the screen', () => {
  it('edits a draft: the form opens with its values and saves with the poId', async () => {
    const user = userEvent.setup();
    const calls = mount(canned());
    await user.click(await screen.findByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    const form = await screen.findByRole('form', { name: de.po.d236.action.edit });
    expect(within(form).getByDisplayValue('Rampe 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    const upsert = calls.find((c) => c.action === 'po_upsert');
    expect(upsert?.input.poId).toBe('po_1');
    expect(upsert?.input.note).toBe('Rampe 3');
  });

  it('changes a sent order through po_revise (a versioned amendment), never a draft edit', async () => {
    const user = userEvent.setup();
    const sent = PO({ status: 'sent' });
    const calls = mount(canned(sent, { po_get: DETAIL(sent), po_revise: ok({ poId: 'po_1', amendmentId: 'poamd_1', reused: false }) }));
    await user.click(await screen.findByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    expect(screen.queryByRole('menuitem', { name: de.po.d236.action.edit })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('menuitem', { name: de.po.action.revise }));
    expect(calls.some((c) => c.action === 'po_revise')).toBe(true);
  });

  it('labels a match row with its own state, never the order status (ek-match-label)', async () => {
    const user = userEvent.setup();
    const sent = PO({ status: 'sent' });
    mount(canned(sent, { po_get: DETAIL(sent, [{ id: 'm1', billId: 'b1', status: 'variance', priceVarianceRappen: 1250 }]) }));
    await user.click(await screen.findByText('BE-2026-0001'));
    expect(await screen.findByText(de.po.matchStatus.variance)).toBeInTheDocument();
  });

  it('shows the words of a VAT refusal (ek-list-errors)', async () => {
    const user = userEvent.setup();
    mount(canned(PO(), { po_upsert: reject('tax_code_required', { position: 1 }) }));
    await user.click(await screen.findByRole('button', { name: de.po.action.new }));
    const form = await screen.findByRole('form', { name: de.po.action.new });
    await user.click(within(form).getAllByRole('combobox', { name: de.po.field.supplier })[0]!);
    await user.click(await screen.findByRole('option', { name: 'Muster Lieferant GmbH' }));
    await user.type(within(form).getByRole('textbox', { name: de.po.d236.field.text }), 'Montage');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    expect(await screen.findByText(de.po.error.tax_code_required)).toBeInTheDocument();
  });

  it('lists suppliers first in the supplier picker (ek-use-supplier-pick)', async () => {
    const user = userEvent.setup();
    mount(canned());
    await user.click(await screen.findByRole('button', { name: de.po.action.new }));
    const form = await screen.findByRole('form', { name: de.po.action.new });
    await user.click(within(form).getAllByRole('combobox', { name: de.po.field.supplier })[0]!);
    const options = await screen.findAllByRole('option');
    const names = options.map((o) => o.textContent);
    expect(names.indexOf('Muster Lieferant GmbH')).toBeLessThan(names.indexOf('Kundin AG'));
  });
});
