/**
 * C02 US-C02.6 and US-C02.11 (slice S5a, D232) in the Studio: the quote form sends every field the
 * engine takes, a draft is edited through `quotes_update`, the accept step asks which options the
 * customer takes, a convert can take a subset, and a converted quote offers Duplizieren. Copy is
 * asserted through the catalogue. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Quotes from './index';
import de from './messages.de-CH.json';
import { linePayload, draftFromQuote, blankLine } from './QuoteEditor';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const QUOTE = (over: Record<string, unknown> = {}) => ({
  id: 'q_1',
  number: 'O-2026-0001',
  contactId: 'contact_1',
  status: 'sent',
  totalMinor: 200000,
  currency: 'CHF',
  validUntil: '2027-01-31',
  version: 1,
  expired: false,
  ...over,
});

const LINES = [
  { position: 1, description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, lineTotalMinor: 100000, taxCode: 'UST81', itemId: null, optional: false },
  { position: 2, description: 'Umsetzung', quantityMilli: 2000, unitPriceMinor: 50000, lineTotalMinor: 100000, taxCode: 'UST81', itemId: null, optional: false },
  { position: 3, description: 'Option: Wartung', quantityMilli: 1000, unitPriceMinor: 30000, lineTotalMinor: 30000, taxCode: 'UST81', itemId: null, optional: true },
];

const base = (quote = QUOTE(), figures: Record<string, unknown> = { offeredGrossMinor: 216200, optionsTotalMinor: 30000 }): Canned => ({
  quotes_list: ok({ documents: [quote], truncated: false, total: 1 }),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Atelier Feldmann GmbH' }] }),
  vat_codes: ok({ taxCodes: [{ code: 'UST81', kind: 'output', rateBp: 810, active: true, label: 'Normalsatz' }] }),
  list_items: ok({ items: [] }),
  quotes_get: ok({ document: { ...quote, intro: 'Gerne offerieren wir', outro: null }, lines: LINES, figures }),
});

function mount(canned: Canned) {
  const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
  render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Quotes />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

describe('the quote form payload (US-C02.6)', () => {
  it('a line carries quantity, VAT code, item, optional and the price', () => {
    const line = { ...blankLine(), itemId: 'it_1', description: 'Beratung', quantity: '2.5', price: '160.00', taxCode: 'UST81', optional: true };
    expect(linePayload(line)).toEqual({
      itemId: 'it_1',
      description: 'Beratung',
      quantityMilli: 2500,
      unitPriceMinor: 16000,
      taxCode: 'UST81',
      optional: true,
    });
    // An item line without a typed price is priced by the engine (D00); a free line keeps the refusal.
    expect(linePayload({ ...line, price: '' })).not.toHaveProperty('unitPriceMinor');
    expect(linePayload({ ...line, itemId: '', price: '' }).unitPriceMinor).toBe(-1);
  });

  it('reads a stored draft back into the form, the option flag included', () => {
    const d = draftFromQuote({ document: { contactId: 'c', currency: 'EUR', validUntil: '2026-12-31', intro: 'Hallo', outro: 'Gruss' }, lines: LINES });
    expect(d.currency).toBe('EUR');
    expect(d.intro).toBe('Hallo');
    expect(d.lines.map((l) => [l.quantity, l.price, l.optional])).toEqual([['1', '1000.00', false], ['2', '500.00', false], ['1', '300.00', true]]);
  });
});

describe('the Studio quote flow (US-C02.6, US-C02.11)', () => {
  it('Offerte anlegen saves quantity, VAT code, intro, outro, currency and the option through quotes_create', async () => {
    const asked = mount({ ...base(), quotes_create: ok({ document: { id: 'q_new' } }) });
    await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.create }));
    const form = screen.getByRole('form', { name: de.quotes.action.create });
    await userEvent.type(within(form).getByLabelText(de.quotes.field.lineDesc), 'Konzept');
    const qty = within(form).getByLabelText(de.quotes.field.lineQty);
    await userEvent.clear(qty);
    await userEvent.type(qty, '3');
    await userEvent.type(within(form).getByLabelText(de.quotes.field.linePrice), '120.00');
    await userEvent.click(within(form).getByLabelText(de.quotes.field.optional));
    await userEvent.type(within(form).getByLabelText(de.quotes.field.intro), 'Gerne offerieren wir');
    await userEvent.type(within(form).getByLabelText(de.quotes.field.outro), 'Freundliche Grüsse');
    await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
    const call = asked.find((a) => a.action === 'quotes_create');
    expect(call).toBeDefined();
    expect(call?.input).toMatchObject({
      currency: 'CHF',
      intro: 'Gerne offerieren wir',
      outro: 'Freundliche Grüsse',
      lines: [{ description: 'Konzept', quantityMilli: 3000, unitPriceMinor: 12000, optional: true }],
    });
    expect((call?.input.lines as Record<string, unknown>[])[0]).toHaveProperty('taxCode');
  });

  it('a draft opens the same form and saves through quotes_update', async () => {
    const draftQuote = QUOTE({ status: 'draft', number: null });
    const asked = mount({ ...base(draftQuote), quotes_update: ok({ document: { id: 'q_1' } }) });
    await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.edit }));
    expect(await screen.findByDisplayValue('Gerne offerieren wir')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
    const call = asked.find((a) => a.action === 'quotes_update');
    expect(call?.input.quoteId).toBe('q_1');
    expect((call?.input.patch as { lines: unknown[] }).lines).toHaveLength(3);
    expect(asked.some((a) => a.action === 'quotes_create')).toBe(false);
  });

  it('accepting a quote with options asks which ones, then sends the picks', async () => {
    const asked = mount({ ...base(), quotes_accept: ok({ document: { id: 'q_1' } }) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const accept = await screen.findByRole('button', { name: de.quotes.action.mark_accepted });
    await screen.findAllByText(de.quotes.field.optionsTotal);
    await userEvent.click(accept);
    expect(asked.some((a) => a.action === 'quotes_accept')).toBe(false);
    const pick = screen.getByRole('group', { name: de.quotes.accept.pick });
    await userEvent.click(within(pick).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.mark_accepted }));
    expect(asked.find((a) => a.action === 'quotes_accept')?.input.pickedOptions).toEqual([3]);
  });

  it('an accepted quote converts a ticked subset of its convertible positions', async () => {
    const accepted = QUOTE({ status: 'accepted' });
    const asked = mount({
      ...base(accepted, { offeredGrossMinor: 216200, optionsTotalMinor: 30000, accepted: { pickedOptions: [3], totalMinor: 230000, grossMinor: 248630 } }),
      quotes_convert: ok({ document: { id: 'inv_1' } }),
    });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const group = await screen.findByRole('group', { name: de.quotes.convert.positions });
    const boxes = within(group).getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    await userEvent.click(boxes[1]);
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.convert_invoice }));
    expect(asked.find((a) => a.action === 'quotes_convert')?.input).toMatchObject({ to: 'invoice', positions: [1, 3] });
  });

  it('a converted quote offers no convert action but Duplizieren, and names already_converted', async () => {
    const converted = QUOTE({ status: 'converted' });
    const asked = mount({ ...base(converted), duplicate_document: ok({ document: { id: 'q_2' } }) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    expect(screen.queryByRole('button', { name: de.quotes.action.convert_invoice })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.quotes.action.convert_order })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.duplicate }));
    expect(asked.find((a) => a.action === 'duplicate_document')?.input.documentId).toBe('q_1');
  });

  it('shows the engine refusal already_converted with its way out', async () => {
    mount({
      ...base(QUOTE({ status: 'accepted' })),
      quotes_convert: { status: 422, body: { ok: false, error: 'already_converted', target: { kind: 'sales_order' } } },
    });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.convert_invoice }));
    expect(await screen.findByText(de.quotes.error.already_converted)).toBeInTheDocument();
  });
});

describe('one "In Auftrag umwandeln" on an accepted quote (D235 US-D03.16, use-two-orders)', () => {
  it('shows one convert-to-order button; by default it raises the D03 sales order', async () => {
    const asked = mount({ ...base(QUOTE({ status: 'accepted' })), sales_order_from_quote: ok({ salesOrder: { id: 'so_1' } }) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const buttons = await screen.findAllByRole('button', { name: de.quotes.action.convert_order });
    expect(buttons).toHaveLength(1);
    await userEvent.click(buttons[0] as HTMLElement);
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_from_quote')).toBe(true));
    expect(asked.some((a) => a.action === 'quotes_convert')).toBe(false);
  });

  it('sales_orders.quote_converts_to = document_order makes the A10 order document instead', async () => {
    const asked = mount({
      ...base(QUOTE({ status: 'accepted' })),
      settings_get: ok({ setting: { key: 'sales_orders.quote_converts_to', value: 'document_order' } }),
      quotes_convert: ok({ document: { id: 'ord_1' } }),
    });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.convert_order }));
    await waitFor(() => expect(asked.find((a) => a.action === 'quotes_convert')?.input).toMatchObject({ to: 'order' }));
    expect(asked.some((a) => a.action === 'sales_order_from_quote')).toBe(false);
  });
});
