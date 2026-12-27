/**
 * D236 Einkauf, slice PO: the Bestellungen screen's new paths. A comma price reaches the engine as 12.50 (never 12),
 * a free-text line with its VAT code, the draft edit, the amendment instead of a draft revise, the match row's own
 * label and the refusal copy. Copy goes through the catalogue, never a literal typed here.
 */
import { describe, it, expect } from 'vitest';
import { cleanup, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';

import { personIs } from '../../lib/person';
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
    const r = upsertBodyOf({ ...base, lines: [{ itemId: 'i', description: '', qty: '2,5', price: '12,50', priceUnit: '1', taxCode: 'VST-M', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedMissing: null, suggestedCurrency: null, suggestedSource: null, priceTyped: false, blanketLineId: '' }] });
    // The price was typed beside no purchase unit, so it is said to be per the main unit.
    expect('body' in r && (r.body.lines as Record<string, unknown>[])[0]).toEqual({ qtyMilli: 2500, itemId: 'i', unitPriceMicro: 12_500_000, taxCode: 'VST-M', purchaseFactor: 1 });
  });
  it('keeps a free-text line and refuses an unreadable price', () => {
    const free = upsertBodyOf({ ...base, lines: [{ itemId: '', description: 'Montage', qty: '1', price: '450', priceUnit: '1', taxCode: 'none', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedMissing: null, suggestedCurrency: null, suggestedSource: null, priceTyped: false, blanketLineId: '' }] });
    expect('body' in free && (free.body.lines as Record<string, unknown>[])[0]).toEqual({ qtyMilli: 1000, description: 'Montage', unitPriceMicro: 450_000_000, taxCode: 'none' });
    const bad = upsertBodyOf({ ...base, lines: [{ itemId: 'i', description: '', qty: '1', price: '12,50,1', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedMissing: null, suggestedCurrency: null, suggestedSource: null, priceTyped: false, blanketLineId: '' }] });
    expect(bad).toEqual({ bad: 'price' });
  });
  it('D354: a line sends its own delivery place, and nothing when it goes where the order goes', () => {
    const line = { itemId: 'i', description: '', qty: '1', price: '', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedCurrency: null, suggestedSource: null, suggestedMissing: null, priceTyped: false, blanketLineId: '' };
    const sent = ['', 'loc_2'].map((locationId) => upsertBodyOf({ ...base, lines: [{ ...line, locationId }] }));
    expect(sent.map((r) => 'body' in r && (r.body.lines as Record<string, unknown>[])[0])).toEqual([{ qtyMilli: 1000, itemId: 'i' }, { qtyMilli: 1000, itemId: 'i', locationId: 'loc_2' }]);
  });
  it('S44: an empty price sends nothing, a typed 0 is a free sample', () => {
    const line = { itemId: '', description: 'Muster', qty: '1', price: '', priceUnit: '1', taxCode: 'none', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedMissing: null, suggestedCurrency: null, suggestedSource: null, priceTyped: false, blanketLineId: '' };
    const sent = ['', '0'].map((price) => upsertBodyOf({ ...base, lines: [{ ...line, price }] }));
    expect(sent.map((r) => 'body' in r && (r.body.lines as Record<string, unknown>[])[0].unitPriceMicro)).toEqual([undefined, 0]);
  });
  it('sends the unit a price is for, and says the main unit once it is cleared', () => {
    const line = { itemId: 'i', description: '', qty: '2', price: '60', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, locationId: '', suggestedUnit: 'Karton', suggestedFactor: 12, suggestedMicro: null, statedPer: null, suggestedMissing: null, suggestedCurrency: null, suggestedSource: null, priceTyped: false, blanketLineId: '' };
    const sent = (purchaseUnit: string, purchaseFactor: string) => {
      const r = upsertBodyOf({ ...base, lines: [{ ...line, purchaseUnit, purchaseFactor }] });
      return 'body' in r ? (r.body.lines as Record<string, unknown>[])[0] : r;
    };
    expect(sent('Karton', '12')).toMatchObject({ qtyMilli: 2000, purchaseUnit: 'Karton', purchaseFactor: 12 });
    expect(sent('', '')).toMatchObject({ qtyMilli: 2000, purchaseFactor: 1 });
    expect(sent('', '')).not.toHaveProperty('purchaseUnit');
  });
  it('sends the rule of the terms only when the order names one, and never without days (A00 §12)', () => {
    const sent = (over: object) => {
      const r = upsertBodyOf({ ...base, lines: [], ...over });
      return 'body' in r ? r.body : {};
    };
    expect(sent({ paymentTermsDays: '30' })).not.toHaveProperty('paymentTermsRule');
    expect(sent({ paymentTermsDays: '30', paymentTermsRule: 'month_end_days' })).toMatchObject({ paymentTermsDays: 30, paymentTermsRule: 'month_end_days' });
    // Empty on a new order: left out, so the supplier's own terms apply; on an edit it clears.
    expect(sent({ paymentTermsDays: '', paymentTermsRule: 'month_end_days' })).not.toHaveProperty('paymentTermsDays');
    expect(sent({ poId: 'po_1', paymentTermsDays: '', paymentTermsRule: 'month_end_days' })).toMatchObject({ paymentTermsDays: null });
    expect(sent({ paymentTermsDays: '', paymentTermsRule: 'month_end_days' })).not.toHaveProperty('paymentTermsRule');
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

  it('leaves a day TILL worked out to the engine, and sends one somebody typed or that no edit may lose (ek-po-dates)', async () => {
    const save = async (rule: string | null, po: Record<string, unknown>) => {
      const user = userEvent.setup();
      const settings = (input: Record<string, unknown>) => (input.key === 'purchasing.expected_day' && rule !== null ? ok({ setting: { value: rule } }) : reject('not_found'));
      const calls = mount(canned(PO(po), { settings_get: settings }));
      await user.click(await screen.findByText('BE-2026-0001'));
      await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
      await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
      await screen.findByRole('form', { name: de.po.d236.action.edit });
      await user.click(screen.getByRole('button', { name: de.po.action.save }));
      const sent = calls.find((c) => c.action === 'po_upsert')?.input ?? {};
      cleanup();
      return sent.expectedOn;
    };
    const workedOut = { expectedOn: '2026-11-30', expectedOnManual: false };
    expect(await save('every_line', workedOut)).toBeUndefined();
    expect(await save('every_line', { ...workedOut, expectedOnManual: true })).toBe('2026-11-30');
    // Lines with a typed price bring no day under this rule, so the shown one is stored.
    expect(await save('filled_price', workedOut)).toBe('2026-11-30');
    expect(await save(null, workedOut)).toBe('2026-11-30');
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

  it('a half-typed new order is not touched by the edit of a stored one, nor shown in it (D315)', async () => {
    const user = userEvent.setup();
    const calls = mount(canned());
    const price = () => screen.getByRole('dialog').querySelector<HTMLInputElement>('.po-lines input.po-num')!;
    await screen.findByText('BE-2026-0001');
    await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]);
    await user.type(price(), '7');
    const typed = price().value;
    await user.keyboard('{Escape}');
    await user.click(screen.getByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    const form = await screen.findByRole('form', { name: de.po.d236.action.edit });
    expect(within(form).getByDisplayValue('Rampe 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(calls.some((c) => c.action === 'po_upsert')).toBe(true));
    await user.keyboard('{Escape}');
    await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]);
    expect(price()).toHaveValue(typed);
    expect(within(screen.getByRole('dialog')).queryByDisplayValue('Rampe 3')).toBeNull();
  });

  it('what a new order holds shows and is sent, also when its setting or its list could not be read (D315)', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const open = async (extra: Canned) => {
      const calls = mount(canned(PO(), extra));
      await screen.findByText('BE-2026-0001');
      await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]!);
      return { calls, form: await screen.findByRole('form', { name: de.po.action.new }) };
    };
    const choose = async (form: HTMLElement, label: string, option: string) => {
      await user.click(within(form).getAllByRole('combobox', { name: label })[0]!);
      await user.click(await screen.findByRole('option', { name: option }));
    };
    let page = await open({ settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.price_units' } }) });
    await choose(page.form, de.po.field.supplier, 'Muster Lieferant GmbH');
    await user.type(within(page.form).getByRole('textbox', { name: de.po.d236.field.text }), 'Schrauben');
    await user.type(within(page.form).getByRole('textbox', { name: de.po.field.price }), '7');
    await choose(page.form, de.po.d236.field.priceUnit, de.po.d236.field.perUnits.replace('{n}', '100'));
    await user.click(within(page.form).getByRole('button', { name: de.po.d236.action.moreFields }));
    await user.type(within(page.form).getByLabelText(de.po.d236.field.shipVia), 'Camion');
    cleanup();

    page = await open({ list_contacts: ok({ contacts: [] }) });
    expect(within(page.form).getByRole('combobox', { name: de.po.d236.field.priceUnit })).toHaveTextContent(de.po.d236.field.perUnits.replace('{n}', '100'));
    expect(within(page.form).getByRole('combobox', { name: de.po.field.supplier })).toHaveTextContent('Nicht in der Liste');
    expect(within(page.form).getByLabelText(de.po.d236.field.shipVia)).toHaveValue('Camion');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(page.calls.find((c) => c.action === 'po_upsert')?.input).toMatchObject({ lines: [{ priceUnit: 100 }] }));
  });

  it('an order found again shows today\'s price and the unit that goes out, also when the setting could not be read (D315)', async () => {
    personIs('studio');
    const user = userEvent.setup();
    // The engine answers per the unit it is asked for, else per the supplier's.
    const row = (micro: number, factor: number) => (input: Record<string, unknown>) => {
      const asked = typeof input.purchaseFactor === 'number' ? input.purchaseFactor : factor;
      return ok({ unitPriceMicro: (micro / factor) * asked, priceCurrency: 'CHF', priceSource: 'supplier', taxCode: 'VST-M', purchaseUnit: asked === 1 ? null : 'Karton', purchaseFactor: asked === 1 ? null : asked });
    };
    const open = async (extra: Canned) => {
      const calls = mount(canned(PO(), extra));
      await screen.findByText('BE-2026-0001');
      await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]!);
      return { calls, form: await screen.findByRole('form', { name: de.po.action.new }) };
    };
    const choose = async (form: HTMLElement, label: string, option: string) => {
      await user.click(within(form).getAllByRole('combobox', { name: label })[0]!);
      await user.click(await screen.findByRole('option', { name: option }));
    };
    const unit = (form: HTMLElement) => within(form).getByLabelText(de.po.w3.field.purchaseUnit);
    const factor = (form: HTMLElement) => within(form).getByLabelText(de.po.w3.field.purchaseFactor);
    let page = await open({ po_line_suggest: row(120_000_000, 12) });
    await choose(page.form, de.po.field.supplier, 'Muster Lieferant GmbH');
    await choose(page.form, de.po.field.item, 'Rohstoff');
    await waitFor(() => expect(factor(page.form)).toHaveValue('12'));
    await user.clear(within(page.form).getByLabelText(de.po.field.qty));
    await user.type(within(page.form).getByLabelText(de.po.field.qty), '5');
    cleanup();

    page = await open({ po_line_suggest: row(300_000_000, 24) });
    await waitFor(() => expect(within(page.form).getByLabelText(de.po.field.price)).toHaveAttribute('placeholder', '150.00'));
    // Five cartons of twelve were ordered: they stay cartons of twelve, at today's price for one of those.
    expect(unit(page.form)).toHaveValue('Karton');
    expect(factor(page.form)).toHaveValue('12');
    expect(page.calls.find((c) => c.action === 'po_line_suggest')?.input).toMatchObject({ itemId: 'item_1', qty: 5 });
    // Taken away, the unit does not come back with the next opening: five pieces never turn into five cartons.
    await user.clear(unit(page.form));
    await user.clear(factor(page.form));
    cleanup();

    page = await open({ po_line_suggest: row(300_000_000, 24) });
    await waitFor(() => expect(within(page.form).getByLabelText(de.po.field.price)).toHaveAttribute('placeholder', '12.50'));
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(page.calls.find((c) => c.action === 'po_upsert')?.input).toMatchObject({ lines: [{ qtyMilli: 5000, purchaseFactor: 1 }] }));
  });

  it('an order let go and taken back asks for today\'s price again, also after the price changed meanwhile', async () => {
    personIs('studio');
    const user = userEvent.setup();
    let micro = 12_000_000;
    const open = async () => {
      const calls = mount(canned(PO(), { po_line_suggest: () => ok({ unitPriceMicro: micro, priceCurrency: 'CHF', priceSource: 'supplier', taxCode: 'VST-M', purchaseUnit: null, purchaseFactor: null }) }));
      await screen.findByText('BE-2026-0001');
      await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]!);
      return { calls, form: await screen.findByRole('form', { name: de.po.action.new }) };
    };
    let { form, calls } = await open();
    for (const [label, option] of [[de.po.field.supplier, 'Muster Lieferant GmbH'], [de.po.field.item, 'Rohstoff']] as const) {
      await user.click(within(form).getAllByRole('combobox', { name: label })[0]!);
      await user.click(await screen.findByRole('option', { name: option }));
    }
    const price = () => within(form).getByLabelText(de.po.field.price);
    await waitFor(() => expect(price()).toHaveAttribute('placeholder', '12.00'));
    cleanup();
    ({ form, calls } = await open());
    await waitFor(() => expect(price()).toHaveAttribute('placeholder', '12.00'));
    micro = 15_000_000;
    const asked = calls.filter((c) => c.action === 'po_line_suggest').length;
    await user.click(screen.getByRole('button', { name: 'Eingaben verwerfen' }));
    expect(calls.filter((c) => c.action === 'po_line_suggest')).toHaveLength(asked);
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(price()).toHaveAttribute('placeholder', '15.00'));
  });
});

describe('sending an order with a line nobody has a price for', () => {
  it('names the line, instead of asking to try again', async () => {
    const user = userEvent.setup();
    const po = PO({ status: 'draft' });
    mount(canned(po, { po_get: DETAIL(po), po_send: reject('price_unknown', { position: 2 }) }));
    await user.click(await screen.findByText('BE-2026-0001'));
    const send = (await screen.findAllByRole('button', { name: new RegExp(de.po.action.send) }))[0]!;
    // The send takes a press once it has stood there for a moment (US-D02.84).
    await new Promise((r) => { setTimeout(r, 650); });
    await user.click(send);
    expect(await screen.findByText('Position 2 hat noch keinen Preis. Trage ihn ein, bei einem Gratismuster 0.00.')).toBeInTheDocument();
  });
});

describe('the order detail in a purchase unit', () => {
  it('says how many pieces one carton is, and what the price is for', async () => {
    const line = { id: 'pl_1', itemId: 'item_1', description: 'Rohstoff', qty: 2, qtyMilli: 2000, unitPriceRappen: 6000, unitPriceMicro: 60_000_000, priceUnit: 1, lineTotalRappen: 12000, taxCode: 'VST-M', receivedQty: 0, billedQty: 0, openQty: 2, purchaseUnit: 'Karton', purchaseFactor: 12 };
    mount(canned(PO({ status: 'sent' }), { po_get: ok({ po: PO({ status: 'sent' }), lines: [line], receipts: [], matches: [] }) }));
    await userEvent.setup().click(await screen.findByText('BE-2026-0001'));
    expect(await screen.findByRole('cell', { name: '2 Karton (12)' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '60.00 / Karton' })).toBeInTheDocument();
  });

  it('counts a line without a purchase unit in the main unit of its item', async () => {
    const line = { id: 'pl_1', itemId: 'item_1', description: 'Rohstoff', qty: 6, qtyMilli: 6000, unitPriceRappen: 260, unitPriceMicro: 2_600_000, priceUnit: 1, lineTotalRappen: 1560, taxCode: 'VST-M', receivedQty: 0, billedQty: 0, openQty: 6 };
    const po = PO({ status: 'sent' });
    mount(canned(po, { po_get: ok({ po, lines: [line], receipts: [], matches: [] }), list_items: ok({ items: [{ id: 'item_1', name: 'Rohstoff', unit: 'piece' }] }) }));
    await userEvent.setup().click(await screen.findByText('BE-2026-0001'));
    expect(await screen.findByRole('cell', { name: '6 Stück' })).toBeInTheDocument();
  });

  it('S44: a line nobody has a price for says so, and so do the totals', async () => {
    const line = { id: 'pl_1', itemId: null, description: 'Montage', qty: 2, qtyMilli: 2000, unitPriceRappen: null, unitPriceMicro: null, priceUnit: 1, lineTotalRappen: null, taxCode: 'VST-M', receivedQty: 0, billedQty: 0, openQty: 2 };
    const po = PO({ status: 'draft', unpricedLines: 1, totalRappen: 0, netRappen: 0, vatRappen: 344, grossRappen: 0 });
    mount(canned(po, { po_get: ok({ po, lines: [line], receipts: [], matches: [] }) }));
    await userEvent.setup().click(await screen.findByText('BE-2026-0001'));
    expect(await screen.findByText('Montage')).toBeInTheDocument();
    expect(screen.getAllByText('Preis fehlt').length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText(/\b0\.00/)).toBeNull();
    // The VAT of the priced lines alone is not the VAT of the order.
    expect(screen.queryByText(/3\.44/)).toBeNull();
  });
});

describe('the proposed price (D02 section 7e)', () => {
  /** A supplier who states CHF 500.00; the engine answers what the order would take. */
  const priced = (input: Record<string, unknown>): RestResponse => {
    const base = { priceSource: 'supplier', taxCode: 'VST-M', sourceCurrency: 'CHF', purchaseUnit: null, purchaseFactor: null };
    if (input.currency === 'USD') return ok({ ...base, unitPriceMicro: null, priceUnit: 1, priceCurrency: 'CHF', priceMissing: 'needs_fx_rate' });
    if (input.currency === 'EUR') return ok({ ...base, unitPriceMicro: 6_330_000, priceUnit: 100, priceCurrency: 'EUR', priceMissing: null });
    return ok({ ...base, unitPriceMicro: Number(input.qty) >= 10 ? 4_500_000 : 5_000_000, priceUnit: 1, priceCurrency: 'CHF', priceMissing: null });
  };
  const open = async (defaultCurrency: string) => {
    const user = userEvent.setup();
    const c = canned(PO(), { list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster Lieferant GmbH', partyRole: 'vendor', defaultCurrency }] }) });
    c.po_line_suggest = priced;
    const calls = mount(c);
    await user.click(await screen.findByRole('button', { name: de.po.action.new }));
    const form = await screen.findByRole('form', { name: de.po.action.new });
    await user.click(within(form).getAllByRole('combobox', { name: de.po.field.supplier })[0]!);
    await user.click(await screen.findByRole('option', { name: 'Muster Lieferant GmbH' }));
    await user.click(within(form).getAllByRole('combobox', { name: de.po.field.item })[0]!);
    await user.click(await screen.findByRole('option', { name: 'Rohstoff' }));
    return { user, form, calls, price: within(form).getByRole('textbox', { name: de.po.field.price }) };
  };

  it("shows the engine's price in the order's currency with its price unit, and says where it comes from", async () => {
    const { form, calls, price } = await open('EUR');
    await waitFor(() => expect(price).toHaveAttribute('placeholder', '6.33'));
    expect(price).toHaveAccessibleDescription('Lieferantenpreis in CHF');
    expect(within(form).getByRole('combobox', { name: de.po.d236.field.priceUnit })).toHaveTextContent('100');
    expect(calls.filter((c) => c.action === 'po_line_suggest').at(-1)?.input).toMatchObject({ supplierContactId: 'contact_1', itemId: 'item_1', currency: 'EUR', qty: 1 });
  });

  it('proposes nothing without a rate: the price is missing, and the reason is said', async () => {
    const { form, price } = await open('USD');
    await waitFor(() => expect(price).toHaveAttribute('placeholder', 'Preis fehlt'));
    expect(within(form).getByText(de.po.error.needs_fx_rate)).toBeInTheDocument();
    expect(within(form).getByRole('link', { name: de.po.action.toRates })).toHaveAttribute('href', '/fx');
  });

  it('asks again when the quantity changes, and stops when a price is typed', async () => {
    const { user, form, calls, price } = await open('CHF');
    await waitFor(() => expect(price).toHaveAttribute('placeholder', '5.00'));
    const qty = within(form).getByRole('textbox', { name: de.po.field.qty });
    await user.clear(qty);
    await user.type(qty, '10');
    await waitFor(() => expect(price).toHaveAttribute('placeholder', '4.50'));
    await user.type(price, '4');
    const n = calls.filter((c) => c.action === 'po_line_suggest').length;
    await user.type(qty, '0');
    expect(calls.filter((c) => c.action === 'po_line_suggest')).toHaveLength(n);
  });
});
