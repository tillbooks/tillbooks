/**
 * C02 US-C02.6 and US-C02.11 (slice S5a, D232) in the Studio: the quote form sends every field the
 * engine takes, a draft is edited through `quotes_update`, the accept step asks which options the
 * customer takes, a convert can take a subset, and a converted quote offers Duplizieren. Copy is
 * asserted through the catalogue. Fixtures are synthetic.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Quotes from './index';
import de from './messages.de-CH.json';
import { linePayload, draftFromQuote, blankLine } from './QuoteEditor';

// The form of the old editor lies over the list; the page has its own tests (`Quotes.page.engine.test.tsx`).
vi.mock('../Documents/editorLayout', async (original) => ({ ...(await original<typeof import('../Documents/editorLayout')>()), useEditorLayout: () => 'classic' as const }));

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

  // G1 code critic r4: a stored line's id and unit stamp go back on save, so a box line stays a box line.
  it('sends a stored line back with its id and its unit stamp', () => {
    const d = draftFromQuote({ document: {}, lines: [{ id: 'dl_1', itemId: 'it_1', description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1 }] });
    const out = linePayload(d.lines[0]);
    expect({ id: out.id, unit: out.unit, unitNum: out.unitNum, unitDen: out.unitDen }).toEqual({ id: 'dl_1', unit: 'box', unitNum: 12, unitDen: 1 });
  });
});

describe('the Studio quote flow (US-C02.6, US-C02.11)', () => {
  it('asks for the currency once and offers no purchase VAT code', async () => {
    mount({
      ...base(),
      vat_codes: ok({
        taxCodes: [
          { code: 'UST81', kind: 'output', rateBp: 810, active: true, label: 'Normalsatz' },
          { code: 'VST-M', kind: 'input', rateBp: 810, active: true, label: 'Vorsteuer Material' },
        ],
      }),
    });
    await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.create }));
    const form = screen.getByRole('form', { name: de.quotes.action.create });
    expect(within(form).getAllByText(de.quotes.field.currency)).toHaveLength(1);
    await userEvent.click(within(form).getByRole('combobox', { name: de.quotes.field.lineTax }));
    expect(await screen.findByRole('option', { name: /UST81/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /VST-M/ })).not.toBeInTheDocument();
  });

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

  // Emptying a field is a change like any other: left out of the patch, the stored customer or day silently stayed.
  describe('emptying a field of a stored draft', () => {
    const openDraft = async (stored: Record<string, unknown> = {}, more: Canned = {}) => {
      const asked = mount({ ...base(QUOTE({ status: 'draft', number: null, ...stored })), quotes_update: ok({ document: { id: 'q_1' } }), ...more });
      await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
      await userEvent.click(screen.getByRole('button', { name: de.quotes.action.edit }));
      const form = screen.getByRole('form', { name: de.quotes.action.edit });
      await waitFor(() => expect(screen.getByRole('button', { name: de.quotes.editor.save })).toBeEnabled());
      return { asked, form };
    };
    const savedPatch = async (asked: Array<{ action: string; input: Record<string, unknown> }>) => {
      await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
      await waitFor(() => expect(asked.some((a) => a.action === 'quotes_update')).toBe(true));
      return asked.find((a) => a.action === 'quotes_update')?.input.patch as Record<string, unknown>;
    };
    const emptyCustomer = async (form: HTMLElement) => {
      await userEvent.click(within(form).getByRole('combobox', { name: de.quotes.field.contact }));
      await userEvent.click(await screen.findByRole('option', { name: de.quotes.field.contactPick }));
    };

    it('the customer: the save says there is none, and leaves the day alone', async () => {
      const { asked, form } = await openDraft();
      await emptyCustomer(form);
      const patch = await savedPatch(asked);
      expect(patch.contactId).toBeNull();
      expect(patch.validUntil).toBe('2027-01-31');
    });

    it('a price that moved with the save is named, before and after', async () => {
      const repriced = [{ lineId: 'dl_1', position: 1, beforeMinor: 100000, afterMinor: 120000 }];
      const { asked, form } = await openDraft({}, { quotes_update: ok({ document: { id: 'q_1' }, repriced }) });
      await emptyCustomer(form);
      await savedPatch(asked);
      expect(await screen.findByText(/^Position 1: Preis 1'000\.00 → 1'200\.00$/)).toBeInTheDocument();
    });

    it('a save that moved no price says nothing', async () => {
      const { asked } = await openDraft();
      await savedPatch(asked);
      await waitFor(() => expect(screen.queryByRole('form', { name: de.quotes.action.edit })).not.toBeInTheDocument());
      expect(document.querySelector('.quotes-note')).toBeNull();
    });

    it('the day it is valid until: the save says there is none, and leaves the customer alone', async () => {
      const { asked, form } = await openDraft();
      await userEvent.clear(within(form).getByLabelText(de.quotes.field.valid_until));
      const patch = await savedPatch(asked);
      expect(patch.validUntil).toBeNull();
      expect(patch.contactId).toBe('contact_1');
    });

    it('untouched, both go back as stored', async () => {
      const { asked } = await openDraft();
      expect(await savedPatch(asked)).toMatchObject({ contactId: 'contact_1', validUntil: '2027-01-31' });
    });

    it('a draft that never had them is not told to lose them', async () => {
      const { asked } = await openDraft({ contactId: null, validUntil: null });
      const patch = await savedPatch(asked);
      expect(patch).not.toHaveProperty('contactId');
      expect(patch).not.toHaveProperty('validUntil');
    });

    it('a new quote without a customer sends neither field', async () => {
      const asked = mount({ ...base(), quotes_create: ok({ document: { id: 'q_new' } }) });
      await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.create }));
      await userEvent.type(screen.getByLabelText(de.quotes.field.lineDesc), 'Konzept');
      await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
      const input = asked.find((a) => a.action === 'quotes_create')?.input;
      expect(input).toBeDefined();
      expect(input).not.toHaveProperty('contactId');
      expect(input).not.toHaveProperty('validUntil');
    });

    it('a quote that could not be read cannot be saved: the empty form would write over it', async () => {
      let reads = 0;
      const good = base(QUOTE({ status: 'draft', number: null })).quotes_get as RestResponse;
      // The panel reads it first, the form second: only the form's read fails.
      const asked = mount({
        ...base(QUOTE({ status: 'draft', number: null })),
        quotes_get: () => (++reads === 1 ? good : { status: 422, body: { ok: false, error: 'not_found' } }),
        quotes_update: ok({ document: { id: 'q_1' } }),
      });
      await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
      await userEvent.click(screen.getByRole('button', { name: de.quotes.action.edit }));
      const form = screen.getByRole('form', { name: de.quotes.action.edit });
      await waitFor(() => expect(reads).toBe(2));
      await within(screen.getByRole('dialog', { name: de.quotes.action.edit })).findAllByRole('alert');
      expect(screen.getByRole('button', { name: de.quotes.editor.save })).toBeDisabled();
      fireEvent.submit(form);
      expect(asked.some((a) => a.action === 'quotes_update')).toBe(false);
    });

    it('two clicks on Speichern save once: the second would send the old price back as a typed one', async () => {
      const { asked, form } = await openDraft();
      await emptyCustomer(form);
      fireEvent.submit(form);
      fireEvent.submit(form);
      await waitFor(() => expect(screen.queryByRole('form', { name: de.quotes.action.edit })).not.toBeInTheDocument());
      expect(asked.filter((a) => a.action === 'quotes_update')).toHaveLength(1);
    });

    it('a save that got no answer goes again under the same key, a changed one under a new key', async () => {
      const { asked, form } = await openDraft({}, { quotes_update: { status: 0, body: { ok: false, error: 'transport_error' } } });
      const save = async (n: number) => {
        await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
        await waitFor(() => expect(asked.filter((a) => a.action === 'quotes_update')).toHaveLength(n));
        await waitFor(() => expect(screen.getByRole('button', { name: de.quotes.editor.save })).toBeEnabled());
      };
      await save(1);
      await save(2);
      await emptyCustomer(form);
      await save(3);
      const [a, b, c] = asked.filter((x) => x.action === 'quotes_update').map((x) => x.input.idempotencyKey);
      expect(b).toBe(a);
      expect(c).not.toBe(a);
    });
  });

  // Both panels take the same place at the same height: the one later in the page is the one a person sees and clicks.
  it('the form lies over the quote it edits, and Escape closes the form alone', async () => {
    mount(base(QUOTE({ status: 'draft', number: null })));
    await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.edit }));
    const form = await screen.findByRole('dialog', { name: de.quotes.action.edit });
    const quote = screen.getByRole('dialog', { name: de.quotes.drawer.draftTitle });
    expect(quote.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // From the page itself, where neither panel holds the focus, both would answer the key.
    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: de.quotes.action.edit })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: de.quotes.drawer.draftTitle })).toContainElement(document.activeElement as HTMLElement);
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

  it('a half-typed new quote is not touched by the edit of a stored draft, nor shown in it (D315)', async () => {
    mount({ ...base(QUOTE({ status: 'draft', number: null })), quotes_update: ok({ document: { id: 'q_1' } }) });
    const intro = () => screen.getByLabelText(de.quotes.field.intro);
    await userEvent.click(await screen.findByRole('button', { name: de.quotes.action.create }));
    await userEvent.type(intro(), 'Halb');
    await userEvent.click(screen.getByRole('button', { name: de.quotes.drawer.close }));
    await userEvent.click(screen.getByRole('row', { name: 'Offertentwurf öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.edit }));
    await waitFor(() => expect(intro()).toHaveValue('Gerne offerieren wir'));
    await userEvent.type(intro(), '!');
    expect(screen.queryByRole('button', { name: 'Eingaben verwerfen' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.discard }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.create }));
    expect(intro()).toHaveValue('Halb');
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

/** Design v4.4 section 6 (v4.3 R1): the quote editor on the one Studio contract; read, save, read round trips. */
describe('quote lines, G1 v4.4: the one Studio contract', () => {
  /** What the engine stores from a payload line and answers on the next read (units on: the label as unitLabel). */
  const stored = (out: Record<string, unknown>, unitsOn: boolean) => ({
    id: 'dl_2',
    itemId: out.itemId,
    description: out.description,
    quantityMilli: out.quantityMilli,
    unitPriceMinor: out.unitPriceMinor,
    taxCode: out.taxCode,
    ...(typeof out.unitNum === 'number' && out.unit !== 'piece' ? { unit: out.unit, unitNum: out.unitNum, unitDen: out.unitDen } : {}),
    ...(unitsOn && typeof out.unit === 'string' && out.unitNum === undefined ? { unitLabel: out.unit } : {}),
  });

  it('units on: a label line (unitLabel) goes back as read, with no factor, save after save (shape 1, B9l)', () => {
    const read = { id: 'dl_1', itemId: 'it_1', description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unitLabel: 'box' };
    const first = linePayload(draftFromQuote({ document: {}, lines: [read] }).lines[0], 'piece');
    expect({ id: first.id, unit: first.unit, unitNum: first.unitNum }).toEqual({ id: 'dl_1', unit: 'box', unitNum: undefined });
    const second = linePayload(draftFromQuote({ document: {}, lines: [stored(first, true)] }).lines[0], 'piece');
    expect({ unit: second.unit, unitNum: second.unitNum, unitPriceMinor: second.unitPriceMinor }).toEqual({ unit: 'box', unitNum: undefined, unitPriceMinor: 1200 });
  });

  it('units off: a stock line round-trips as the stock unit at 1/1, the same payload on every save (D278)', () => {
    const read = { id: 'dl_1', itemId: 'it_1', description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 107, taxCode: 'UST81' };
    const first = linePayload(draftFromQuote({ document: {}, lines: [read] }).lines[0], 'piece');
    expect({ unit: first.unit, unitNum: first.unitNum, unitDen: first.unitDen }).toEqual({ unit: 'piece', unitNum: 1, unitDen: 1 });
    const second = linePayload(draftFromQuote({ document: {}, lines: [stored(first, false)] }).lines[0], 'piece');
    expect({ ...second, id: undefined }).toEqual({ ...first, id: undefined });
  });

  it('a picked line with a typed price names the stock unit at 1/1, so quotes_update never meets A1u', () => {
    const picked = { ...blankLine(), itemId: 'it_1', description: 'Mineral', pickedText: 'Mineral', price: '1.07' };
    expect(linePayload(picked, 'piece')).toMatchObject({ itemId: 'it_1', fillFromItem: true, unitPriceMinor: 107, unit: 'piece', unitNum: 1, unitDen: 1 });
    // Without a typed price the pick is a fill with no unit (shape 4).
    expect(linePayload({ ...picked, price: '' }, 'piece')).not.toHaveProperty('unit');
  });
});
