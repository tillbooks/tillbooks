/**
 * The document page against the real engine: what a person types is what is stored, once, whatever the network or a
 * second writer does. Every test drives the route, so the address and the page are tested together.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { ALLOW_ALL as ALLOW, CapabilitiesContext, type Capabilities } from '../../../lib/capabilities';
import { engineBook, type EngineBook, type Row } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

let at = '';
function Where() {
  at = useLocation().pathname;
  return null;
}
function show(book: EngineBook, path: string, rights: Capabilities = ALLOW) {
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <CapabilitiesContext.Provider value={rights}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[path]}>
              <Where />
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
      </CapabilitiesContext.Provider>
    </TillClientProvider>,
  );
}
const last = () => screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' });
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const row = (n: number) => screen.getByRole('group', { name: new RegExp(`^Position ${n}(:|$)`) });
const edits = (book: EngineBook) => book.asked.filter((a) => a.verb === 'document_edit').map((a) => a.input.ops as Row[]);

describe('a new invoice', () => {
  it('stores nothing until the first entry, then holds it, keeps the cursor and takes its address', async () => {
    const book = engineBook();
    show(book, '/documents/new-invoice');
    const user = userEvent.setup();
    await user.click(await last());
    expect(book.count('create_document')).toBe(0);
    await user.type(await last(), 'Montage nach Aufwand');
    await user.keyboard('{Tab}');
    await waitFor(() => expect(document.activeElement).toBe(field('Menge, Position 1')));
    expect(book.count('create_document')).toBe(1);
    const id = at.split('/').pop() as string;
    expect(id).not.toBe('new-invoice');
    const stored = book.read(id);
    expect(stored.lines.map((l) => [l.description, l.quantityMilli, l.priceOpen, l.taxCode])).toEqual([['Montage nach Aufwand', 1000, true, 'UST81']]);
  });

  it('leaving with nothing in it leaves nothing behind', async () => {
    const book = engineBook();
    const { unmount } = show(book, '/documents/new');
    await userEvent.click(await last());
    await userEvent.tab();
    unmount();
    expect(book.documents()).toBe(0);
  });

  it('a lost answer to the first entry makes one invoice', async () => {
    const book = engineBook();
    show(book, '/documents/new-invoice');
    book.then('create_document', 'lose');
    await userEvent.type(await last(), 'Anfahrt');
    await userEvent.keyboard('{Tab}');
    await waitFor(() => expect(screen.getByLabelText('Menge, Position 1')).toBeInTheDocument(), { timeout: 4000 });
    expect(book.documents()).toBe(1);
  });

  it('an invoice begun as one stays one: no kind to choose; from «new» it can be chosen until the first entry', async () => {
    const book = engineBook();
    const first = show(book, '/documents/new-invoice');
    await last();
    expect(screen.queryByRole('button', { name: 'Typ' })).toBeNull();
    first.unmount();
    show(book, '/documents/new?type=quote');
    await last();
    expect(screen.getByRole('heading', { level: 1, name: 'Offerte' })).toBeInTheDocument();
    expect(screen.getByLabelText('Typ')).toBeInTheDocument();
    await userEvent.type(await last(), 'Planung{Tab}');
    await waitFor(() => expect(at).not.toBe('/documents/new'));
    expect(screen.queryByLabelText('Typ')).toBeNull();
    expect(book.read(at.split('/').pop() as string).document.type).toBe('quote');
  });
});

describe('Fällig under terms counted from the month end (A00 §12)', () => {
  it.each(['contact', 'company'] as const)('shows the day the issue will set, and says the terms of the %s that way', async (whose) => {
    const book = engineBook();
    const id = book.draft([{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 8500, taxCode: 'UST81' }]);
    const contactId = book.read(id).document.contactId;
    const none = { paymentTermsDays: null };
    book.must('update_contact', { contactId, patch: whose === 'contact' ? { paymentTermsDays: 10, paymentTermsRule: 'month_end_days' } : none });
    book.must('update_company_profile', { defaultPaymentTermsDays: whose === 'company' ? 10 : 45, defaultPaymentTermsRule: whose === 'company' ? 'month_end_days' : 'days' });
    show(book, `/documents/${id}`);
    const words = whose === 'contact' ? 'Frist des Kunden: 10 Tage ab Monatsende' : 'Frist der Firma: 10 Tage ab Monatsende';
    await waitFor(() => expect(screen.getByRole('button', { name: /^Fällig: \d/ })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /^Fällig: / }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    const shown = screen.getByRole('button', { name: /^Fällig: / }).textContent;
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
    book.must('issue_invoice', { invoiceId: id, idempotencyKey: 'iss' });
    const due = String(book.read(id).document.dueDate);
    expect(shown).toBe(due.split('-').reverse().join('.'));
    expect(due.slice(8)).toBe('10');
  });

  it.each([undefined, 'month_end_days'] as const)("follows the terms of the order it came from, not the customer's (rule %s)", async (rule) => {
    const book = engineBook();
    const line = { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
    const contactId = book.read(book.draft([line])).document.contactId;
    book.must('update_contact', { contactId, patch: { paymentTermsDays: 45 } });
    const order = (book.must('sales_order_create', { contactId, lines: [line], paymentTermsDays: 10, ...(rule === undefined ? {} : { paymentTermsRule: rule }), idempotencyKey: 'o' }) as { salesOrder: { id: string } }).salesOrder;
    book.must('sales_order_confirm', { salesOrderId: order.id, idempotencyKey: 'oc' });
    const id = (book.must('sales_order_invoice', { salesOrderId: order.id, idempotencyKey: 'oi' }) as unknown as { invoiceId: string }).invoiceId;
    show(book, `/documents/${id}`);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Fällig: \d/ })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /^Fällig: / }));
    expect(await screen.findByText(rule === undefined ? 'Frist des Auftrags: 10 Tage' : 'Frist des Auftrags: 10 Tage ab Monatsende')).toBeInTheDocument();
    const shown = screen.getByRole('button', { name: /^Fällig: / }).textContent;
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
    book.must('issue_invoice', { invoiceId: id, idempotencyKey: 'iss' });
    expect(shown).toBe(String(book.read(id).document.dueDate).split('-').reverse().join('.'));
  });
});

describe('the table', () => {
  it('finds an article, takes it with Enter and stands in its quantity, with the engine’s price', async () => {
    const book = engineBook();
    book.item('Kupferrohr 15 mm', 2730, { unit: 'm' });
    const id = book.draft([{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 8500, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'kupfer');
    expect(await screen.findByText('1 Treffer · Enter übernimmt · Esc nur Text')).toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(field('Menge, Position 2')));
    expect(field('Preis, Position 2').value).toBe('27.30');
    await userEvent.keyboard('30{Enter}');
    await waitFor(() => expect(screen.getByTestId('amount-2').textContent).toBe("819.00"));
    expect(document.activeElement).toBe(await last());
    expect(book.read(id).lines[1]).toMatchObject({ quantityMilli: 30000, lineTotalMinor: 81900, priceOrigin: 'calculated' });
  });

  it('a deposit without VAT reads «0 %», and the fold names the rates alone', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Saft', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Wasser', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Harass', quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'none' },
    ]);
    show(book, `/documents/${id}`);
    expect(await screen.findByRole('button', { name: 'MWST 8.1 %' })).toBeInTheDocument();
    expect(screen.queryByText('none')).toBeNull();
    expect(screen.getByText('0 %')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'MWST 8.1 %' }));
    // Once in the opened list, once on the paper.
    expect(screen.getAllByText('Ohne MWST auf 12.00')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Position 3 öffnen' }));
    const vat = await screen.findByRole('combobox', { name: 'MWST-Code, Position 3' });
    expect(vat).not.toHaveTextContent('none');
    expect(vat).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('without any rate the fold names every kind in full', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Ausfuhr', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'EXPORT0' },
      { description: 'Harass', quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'none' },
    ]);
    show(book, `/documents/${id}`);
    expect(await screen.findByRole('button', { name: /Art\. 23.* und Ohne MWST$/ })).toBeInTheDocument();
  });

  it('Esc makes the words free text though articles match', async () => {
    const book = engineBook();
    book.item('Kupferrohr 15 mm', 2730);
    const id = book.draft([{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 8500, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Kupferrohr');
    await userEvent.keyboard('{Escape}{Tab}');
    await waitFor(() => expect(book.read(id).lines).toHaveLength(2));
    expect(book.read(id).lines[1]).toMatchObject({ description: 'Kupferrohr', itemId: null, priceOpen: true });
  });

  it('a price waits visibly: the empty field, the chip in the head, and Ausstellen leads there', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Regie', quantityMilli: 1000, priceOpen: true, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const price = (await screen.findByLabelText('Preis, Position 1')) as HTMLInputElement;
    expect(price.value).toBe('');
    expect(screen.getByRole('button', { name: '1 ohne Preis' })).toBeInTheDocument();
    const issue = screen.getByRole('button', { name: 'Ausstellen' });
    expect(issue).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(issue);
    expect(document.activeElement).toBe(price);
    await userEvent.type(price, '120');
    await userEvent.tab();
    await waitFor(() => expect(screen.queryByRole('button', { name: '1 ohne Preis' })).toBeNull());
    expect(book.read(id).lines[0]).toMatchObject({ unitPriceMinor: 12000, priceOpen: false });
  });

  it('the sign beside a price says where it comes from and opens the place below the line; a typed one goes back there', async () => {
    const book = engineBook();
    const itemId = book.item('Radiator', 78400);
    const id = book.draft([{ itemId, fillFromItem: true, quantityMilli: 2000 }]);
    show(book, `/documents/${id}`);
    const price = (await screen.findByLabelText('Preis, Position 1')) as HTMLInputElement;
    await userEvent.clear(price);
    await userEvent.type(price, '700');
    await userEvent.tab();
    const sign = await screen.findByRole('button', { name: 'Preis, Position 1: Von Hand' });
    expect(sign.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(sign);
    const back = await screen.findByRole('button', { name: 'Zurück auf den berechneten Preis' });
    expect(screen.getByRole('group', { name: 'Preis' }).textContent).toContain('Von Hand');
    expect(book.read(id).lines[0]).toMatchObject({ unitPriceMinor: 70000, priceOrigin: 'typed' });
    await userEvent.click(back);
    await waitFor(() => expect(field('Preis, Position 1').value).toBe('784.00'));
    expect(screen.queryByRole('button', { name: 'Zurück auf den berechneten Preis' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Preis, Position 1: Aus der Preisliste' })).toBeTruthy();
  });

  const place = () => document.querySelector('[data-place="price-steps"]');

  it('the place for the steps of a price is new after every stored save, and only below a line with an article', async () => {
    const book = engineBook();
    const itemId = book.item('Radiator', 78400);
    const id = book.draft([{ itemId, fillFromItem: true, quantityMilli: 2000 }, { description: 'Regie', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Preis, Position 1: Aus der Preisliste' }));
    const first = place();
    expect(first).toHaveAttribute('data-line', book.read(id).lines[0]?.id);
    expect(first).toHaveAttribute('data-currency', 'CHF');
    const quantity = field('Menge, Position 1');
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '3');
    expect(place()).toBe(first);
    await userEvent.tab();
    await waitFor(() => expect(book.read(id).lines[0]?.quantityMilli).toBe(3000));
    await waitFor(() => expect(place()).not.toBe(first));
    expect(place()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Position 2 öffnen' }));
    expect(place()).toBeNull();
  });

  it.each(['read_master_data', 'read_sales'])('without the right %s the place is not there; where the price comes from still is', async (missing) => {
    const book = engineBook();
    const id = book.draft([{ itemId: book.item('Radiator', 78400), fillFromItem: true, quantityMilli: 2000 }]);
    show(book, `/documents/${id}`, { ...ALLOW, can: (cap) => cap !== missing });
    await userEvent.click(await screen.findByRole('button', { name: 'Preis, Position 1: Aus der Preisliste' }));
    expect(screen.getByRole('group', { name: 'Preis' }).textContent).toContain('Aus der Preisliste');
    expect(place()).toBeNull();
  });

  it('on an issued document the sign opens the same place, read only, at the rate of the line’s own day', async () => {
    const book = engineBook();
    const id = book.draft([{ itemId: book.item('Radiator', 78400), fillFromItem: true, quantityMilli: 1000, supplyDate: '2023-06-01' }]);
    book.other(id, [{ op: 'line_set', lineId: book.read(id).lines[0]?.id, fields: { unitPriceMinor: 70000 } }]);
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    book.must('issue_invoice', { invoiceId: id });
    show(book, `/documents/${id}`);
    const sign = await screen.findByRole('button', { name: 'Preis, Position 1: Von Hand' });
    await userEvent.click(sign);
    expect(sign).toHaveAttribute('aria-expanded', 'true');
    expect(place()).toHaveAttribute('data-line', book.read(id).lines[0]?.id);
    const facts = document.querySelector('.beleg-lo');
    expect(facts).toHaveTextContent('Von Hand');
    expect(facts).toHaveTextContent('01.06.2023');
    await waitFor(() => expect(facts).toHaveTextContent('7.7 %'));
    expect(facts?.querySelector('input, button')).toBeNull();
    await userEvent.click(sign);
    expect(place()).toBeNull();
  });

  it('a price that moved in the article waits behind a chip in the head that leads to its line, and one click takes it', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
    const itemId = book.item('Radiator', 78400);
    const id = book.draft([{ description: 'Regie', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' }, { itemId, fillFromItem: true, quantityMilli: 2000 }]);
    book.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 80000 } });
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: '1 Artikel geändert' }));
    const sign = document.activeElement as HTMLElement;
    expect(sign.dataset.change).toBe('unitPriceMinor');
    expect(row(2)).toContainElement(sign);
    await userEvent.click(sign);
    await waitFor(() => expect(field('Preis, Position 2').value).toBe('800.00'));
    await waitFor(() => expect(screen.queryByRole('button', { name: '1 Artikel geändert' })).toBeNull());
  });

  it('an amount that is not the engine’s is never shown as one: it is pale until the answer', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 12500, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const quantity = (await screen.findByLabelText('Menge, Position 1')) as HTMLInputElement;
    book.then('document_edit', 'hold');
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '16');
    await userEvent.tab();
    expect(screen.getByTestId('amount-1').textContent).toBe('125.00');
    expect(screen.getByTestId('amount-1')).toHaveClass('is-stale');
    await waitFor(() => expect(book.held()).toBe(1));
    act(() => book.release());
    await waitFor(() => expect(screen.getByTestId('amount-1').textContent).toBe("2'000.00"));
    expect(screen.getByTestId('amount-1')).not.toHaveClass('is-stale');
  });

  it('takes a description of any length and prints all of it, folded to four lines here', async () => {
    const book = engineBook();
    const long = Array.from({ length: 40 }, (_, i) => `Zeile ${i + 1} der Leistung`).join('\n');
    const id = book.draft([{ description: long, quantityMilli: 1000, unitPriceMinor: 12500, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const text = (await screen.findByLabelText('Beschreibung, Position 1')) as HTMLTextAreaElement;
    expect(text.value).toBe(long);
    expect(text.parentElement).toHaveClass('is-clamped');
    await userEvent.click(within(row(1)).getByRole('button', { name: 'mehr' }));
    expect(text.parentElement).not.toHaveClass('is-clamped');
    expect(within(row(1)).getByRole('button', { name: 'weniger' })).toHaveAttribute('aria-expanded', 'true');
    // The figures keep their row; the first line holds the place of the text that moved below them.
    expect(within(row(1)).getByText('Zeile 1 der Leistung', { selector: '.beleg-first' })).toBeInTheDocument();
    expect(screen.getByLabelText('Preis, Position 1')).toBeInTheDocument();
  });

  it('shows the other VAT rate on its line only, and changes it in the open line', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
      { description: 'Wasser', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST26' },
    ]);
    show(book, `/documents/${id}`);
    await screen.findByLabelText('Preis, Position 1');
    expect(within(row(1)).queryByText('8.1 %')).toBeNull();
    expect(within(row(3)).getByText('2.6 %')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Position 3 öffnen' }));
    await userEvent.click(within(row(3)).getByRole('radio', { name: '8.1 %' }));
    await waitFor(() => expect(book.read(id).lines[2]?.taxCode).toBe('UST81'));
  });

  it('removes a line at once and gives it back from the toast', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
    ]);
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Position 1 entfernen' }));
    expect(await screen.findByText('1 Position entfernt')).toBeInTheDocument();
    expect(book.read(id).lines.map((l) => l.description)).toEqual(['Anfahrt']);
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Anfahrt']));
    expect(await screen.findByText('Rückgängig gemacht')).toBeInTheDocument();
  });

  it('moves a line with the arrow keys, says where it stands and keeps the focus on it', async () => {
    const book = engineBook();
    const id = book.draft(['A', 'B', 'C'].map((description) => ({ description, quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81' })));
    show(book, `/documents/${id}`);
    const grip = await screen.findByRole('button', { name: 'A verschieben' });
    act(() => grip.focus());
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['B', 'A', 'C']));
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('A verschieben'));
    expect(screen.getAllByText(/A verschoben, nach Position 1/).length).toBeGreaterThan(0);
  });

  it('text, group, subtotal and page break stand between the lines and keep their words', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    await last();
    const add = async (name: string) => {
      await userEvent.click(screen.getByRole('button', { name: 'Text, Zwischensumme, Gruppe, Seitenumbruch' }));
      await userEvent.click(await screen.findByRole('menuitem', { name }));
    };
    await add('Text');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Text' })));
    await userEvent.keyboard('Fünf Jahre Garantie');
    await add('Zwischensumme');
    await waitFor(() => expect(book.read(id).parts.map((p) => p.kind)).toEqual(['text', 'subtotal']));
    expect(book.read(id).parts[0]).toMatchObject({ body: 'Fünf Jahre Garantie', hidden: false });
    await waitFor(() => expect(within(screen.getByRole('group', { name: /^Zwischensumme/ })).getByText('200.00')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Druckt' }));
    await waitFor(() => expect(book.read(id).parts[0]?.hidden).toBe(true));
    expect(screen.getByRole('button', { name: 'Druckt nicht' })).toBeInTheDocument();
  });

  it('net, VAT per rate behind one click, and total are the paper’s own figures', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' },
      { description: 'Wasser', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST26' },
    ]);
    show(book, `/documents/${id}`);
    const fold = await screen.findByRole('button', { name: /^MWST 8.1 % und 2.6 %/ });
    expect(screen.getByTestId('beleg-total').textContent).toBe("CHF 1'091.26");
    expect(screen.getByText('81.26')).toBeInTheDocument();
    await userEvent.click(fold);
    expect([...document.querySelectorAll('.beleg-lt')].map((r) => r.textContent)).toEqual(["Netto1'010.00", expect.stringContaining('81.26'), expect.stringMatching(/8\.1.*81\.00$/), expect.stringMatching(/2\.6.*0\.26$/), "Total CHF1'091.26"]);
  });
});

describe('two writers and a bad network', () => {
  it('another person’s line appears while a field is being typed in, and the field keeps its text and cursor', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const text = (await screen.findByLabelText('Beschreibung, Position 1')) as HTMLTextAreaElement;
    await userEvent.click(text);
    await userEvent.type(text, ' im Haus C');
    book.other(id, [{ op: 'line_add', line: { description: 'Vom Agenten', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' } }]);
    await waitFor(() => expect(screen.getByLabelText('Beschreibung, Position 2')).toHaveValue('Vom Agenten'), { timeout: 3000 });
    expect(document.activeElement).toBe(text);
    expect(text.value).toBe('Montage im Haus C');
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage im Haus C', 'Vom Agenten']));
  });

  it('a lost answer is asked again with the same key: the line stands once', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    book.then('document_edit', 'lose');
    await userEvent.type(await last(), 'Anfahrt{Tab}');
    // The line is on screen with the key; stored it is once its answer has come.
    await waitFor(() => expect(screen.getByLabelText('Menge, Position 2')).toBeInTheDocument());
    await waitFor(() => expect(book.count('document_edit')).toBe(2), { timeout: 4000 });
    expect(book.read(id).lines).toHaveLength(2);
    const sent = book.asked.filter((a) => a.verb === 'document_edit');
    expect(new Set(sent.map((a) => a.input.idempotencyKey)).size).toBe(1);
    expect(sent.length).toBe(2);
  });

  it('⌘Z takes back the last step and ⇧⌘Z does it again; in a text not stored yet it stays the browser’s', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const quantity = await screen.findByLabelText('Menge, Position 1');
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '3');
    fireEvent.keyDown(quantity, { key: 'z', ctrlKey: true });
    expect(book.count('document_undo')).toBe(0);
    await userEvent.tab();
    await waitFor(() => expect(book.read(id).lines[0]?.quantityMilli).toBe(3000));
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(book.read(id).lines[0]?.quantityMilli).toBe(1000));
    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    await waitFor(() => expect(book.read(id).lines[0]?.quantityMilli).toBe(3000));
  });

  it('the history lists the steps and goes back to an earlier one', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: book.read(id).lines[0]?.id, fields: { quantityMilli: 4000 } }] });
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_add', line: { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' } }] });
    show(book, `/documents/${id}`);
    await last();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Verlauf' }));
    expect(await screen.findByText(/Position 1, Menge: 1 → 4/)).toBeInTheDocument();
    const back = screen.getAllByRole('button', { name: 'Zurück auf diesen Stand' });
    await userEvent.click(back[0] as HTMLElement);
    await waitFor(() => expect(book.read(id).lines.map((l) => [l.description, l.quantityMilli])).toEqual([['Montage', 4000]]));
  });
});

describe('issuing', () => {
  const ready = (book: EngineBook, iban: string | null = 'CH4431999123000889012') => {
    // Published sample QR-IBAN; without it the company's setting refuses an invoice without a payment part.
    book.must('set_creditor_profile', { ...(iban === null ? {} : { iban }), creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
    book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' } } });
    return book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }]);
  };

  it('says what will be booked, sends no lines, and issues the version on screen', async () => {
    const book = engineBook();
    const id = ready(book);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    // The window picked on 24.12.2026: a title, the total, «Abbrechen» beside the buttons; the card's sentences are gone.
    expect(await within(popup).findByText("CHF 1'081.00")).toBeInTheDocument();
    expect(within(popup).getByRole('heading', { name: 'Rechnung ausstellen' })).toBeInTheDocument();
    expect(within(popup).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
    expect(within(popup).queryByText('Danach nur Gutschrift oder Storno')).toBeNull();
    await userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
    const sent = book.asked.find((a) => a.verb === 'issue_invoice')?.input as Row;
    expect(Object.keys(sent).sort()).toEqual(['expectVersion', 'idempotencyKey', 'invoiceId', 'workspaceId']);
    expect((await screen.findAllByText(/ausgestellt/i)).length).toBeGreaterThan(0);
  });

  it('asks for the missing account number where it is missing, stores it, and issues with it', async () => {
    const book = engineBook();
    const id = ready(book, null);
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'kein Zahlteil' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    await userEvent.type(within(popup).getByLabelText(/IBAN/), 'CH44 3199 9123 0008 8901 2');
    await waitFor(() => expect(within(popup).getByRole('button', { name: 'Ausstellen' })).toBeEnabled());
    await userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
    expect(book.asked.map((a) => a.verb).filter((v) => v === 'set_creditor_profile' || v === 'issue_invoice')).toEqual(['set_creditor_profile', 'issue_invoice']);
  });

  it('stops when someone changed the draft meanwhile: nothing is issued, the new figures are on screen, a second press issues them', async () => {
    const book = engineBook();
    const id = ready(book);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    await within(popup).findByText("CHF 1'081.00");
    book.other(id, [{ op: 'line_add', line: { description: 'Vom Agenten', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' } }]);
    await userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));
    expect(await within(popup).findByText(/eben geändert/)).toBeInTheDocument();
    expect(book.read(id).document.status).toBe('draft');
    expect(await within(popup).findByText("CHF 1'189.10")).toBeInTheDocument();
    await userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });

  it('what is still in a field is stored before the popup opens', async () => {
    const book = engineBook();
    const id = ready(book);
    show(book, `/documents/${id}`);
    const price = (await screen.findByLabelText('Preis, Position 1')) as HTMLInputElement;
    await userEvent.clear(price);
    await userEvent.type(price, '500');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    expect(await within(await screen.findByRole('dialog', { name: /ausstellen/i })).findByText('CHF 540.50')).toBeInTheDocument();
    expect(edits(book)).toHaveLength(1);
  });

  it('an invoice without a customer leads to the customer', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], { contactId: undefined });
    show(book, `/documents/${id}`);
    expect(await screen.findByRole('button', { name: 'Kunde fehlt' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await userEvent.click(await screen.findByRole('option', { name: /Muster AG/ }));
    await waitFor(() => expect(book.read(id).document.contactId).toBe(book.contactId));
    expect(screen.queryByRole('button', { name: 'Kunde fehlt' })).toBeNull();
  });
});

describe('the editor a person chose', () => {
  const choose = async (word: string) => {
    await userEvent.click(await screen.findByRole('button', { name: /Ansicht anpassen/ }));
    const group = await screen.findByRole('radiogroup', { name: 'Beleg-Editor' });
    await userEvent.click(within(group).getByRole('radio', { name: word }));
  };
  const classic = () => screen.findByRole('button', { name: 'Entwurf speichern' });
  const page = () => screen.findByTestId('beleg-total');

  it('the page by default, the classic editor where an admin chose it, and the person’s own word above both', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    await page();
    expect(screen.queryByRole('button', { name: 'Entwurf speichern' })).toBeNull();
    cleanup();
    resetSettingsCatalogForTests();
    book.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    show(book, `/documents/${id}`);
    await classic();
    expect(screen.queryByTestId('beleg-total')).toBeNull();
    await choose('Seite');
    await page();
    cleanup();
    show(book, `/documents/${id}`);
    await page();
  });

  it('choosing the classic editor stores what is still in a field first', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
    show(book, `/documents/${id}`);
    const price = (await screen.findByLabelText('Preis, Position 1')) as HTMLInputElement;
    await userEvent.clear(price);
    await userEvent.type(price, '250');
    book.then('document_edit', 'hold');
    await choose('Bisherig');
    await waitFor(() => expect(book.held()).toBe(1));
    expect(screen.queryByRole('button', { name: 'Entwurf speichern' })).toBeNull();
    book.release();
    await classic();
    await waitFor(() => expect(field('Einzelpreis 1').value).toBe('250.00'));
  });

  it('the way back from the classic editor saves its draft first, and every line keeps its id', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    const id = book.draft([
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Noch offen', quantityMilli: 1000, priceOpen: true, taxCode: 'UST81' },
    ]);
    // A text the classic editor does not show: it must be there again on the page.
    book.other(id, [{ op: 'part_add', ref: 'words', part: { kind: 'text', body: 'Garantie zwei Jahre' } }]);
    const before = book.read(id).lines.map((l) => l.id);
    show(book, `/documents/${id}`);
    await waitFor(() => expect(field('Einzelpreis 1').value).toBe('100.00'));
    expect(field('Einzelpreis 2').value).toBe('');
    await userEvent.clear(field('Einzelpreis 1'));
    await userEvent.type(field('Einzelpreis 1'), '300');
    await choose('Seite');
    await page();
    const now = book.read(id).lines;
    expect(now.map((l) => l.id)).toEqual(before);
    expect(book.read(id).parts).toEqual([expect.objectContaining({ kind: 'text', body: 'Garantie zwei Jahre' })]);
    expect(now.map((l) => [l.unitPriceMinor, l.priceOpen === true])).toEqual([[30000, false], [0, true]]);
    expect(field('Preis, Position 1').value).toBe('300.00');
  });

  it('a new document begun in the classic editor goes along to the page', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    show(book, '/documents/new-invoice');
    await classic();
    await userEvent.type(field('Einzelpreis 1'), '0');
    await userEvent.type(field('Bezeichnung 1'), 'Gratis dazu');
    await choose('Seite');
    await page();
    expect(book.documents()).toBe(1);
    await waitFor(() => expect(at).not.toContain('new-invoice'));
    expect(at).toMatch(/^\/documents\/(?!new)/);
    // A typed 0 is a price: a free item, not an open price.
    expect(book.read(at.split('/').pop() as string).lines[0]).toMatchObject({ description: 'Gratis dazu', unitPriceMinor: 0, priceOpen: false });
  });
});

describe('what happened to a price is said on its line', () => {
  it('a typed price that stays while the unit changes says so, and the note goes with the next touch', async () => {
    const book = engineBook();
    const itemId = book.item('Kupferrohr', 2730, { unit: 'm' });
    book.must('settings_set', { key: 'items.units', value: 'on' });
    book.must('item_unit_set', { itemId, unit: 'Rolle', num: 10, den: 1 });
    const id = book.draft([{ itemId, fillFromItem: true, quantityMilli: 1000 }]);
    const lineId = book.read(id).lines[0]?.id as string;
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId, fields: { unitPriceMinor: 3000 } }] });
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('combobox', { name: /^Einheit, Position 1/ }));
    await userEvent.click(await screen.findByRole('option', { name: /Rolle/ }));
    expect(await within(row(1)).findByText('Preis bleibt')).toBeInTheDocument();
    await userEvent.type(field('Menge, Position 1'), '2');
    await userEvent.tab();
    await waitFor(() => expect(within(row(1)).queryByText('Preis bleibt')).toBeNull());
  });

  it('a stated 0.00 is a free item: no mark, and the invoice can be issued; an open price holds it', async () => {
    const book = engineBook();
    const id = book.draft([
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
      { description: 'Muster', quantityMilli: 1000, priceOpen: true, taxCode: 'UST81' },
    ]);
    show(book, `/documents/${id}`);
    expect(await screen.findByRole('button', { name: '1 ohne Preis' })).toBeInTheDocument();
    await userEvent.type(field('Preis, Position 2'), '0');
    await userEvent.tab();
    await waitFor(() => expect(screen.queryByRole('button', { name: '1 ohne Preis' })).toBeNull());
    expect(book.read(id).lines[1]).toMatchObject({ unitPriceMinor: 0, priceOpen: false });
    expect(screen.getByRole('button', { name: 'Ausstellen' })).toHaveAttribute('aria-disabled', 'false');
  });
});

describe('a long description', () => {
  const LONG = Array.from({ length: 200 }, (_, i) => `${i + 1}. ${'Lieferung und Montage, Transport, Inbetriebnahme. '.repeat(2)}`).join('\n').padEnd(20000, 'x').slice(0, 20000);
  // An article holds 4'000 characters today (`ITEM_TEXT_MAX`, core/sales/item.ts); a field takes 20'000 at the door (`mcp.text_max_length`).
  it('the article’s whole text arrives, and with what is typed after it 20’000 characters stay whole, on screen and in the book', async () => {
    expect(LONG).toHaveLength(20000);
    const book = engineBook();
    const itemId = book.item('Anlage', 100000, { description: LONG.slice(0, 4000) });
    const id = book.draft([{ itemId, fillFromItem: true, quantityMilli: 1000 }]);
    const stored = book.read(id).lines[0]?.description ?? '';
    expect(stored).toContain(LONG.slice(0, 4000).trim());
    show(book, `/documents/${id}`);
    const text = (await screen.findByLabelText('Beschreibung, Position 1')) as unknown as HTMLTextAreaElement;
    expect(text.value).toBe(stored);
    expect(text.maxLength).toBe(-1);
    fireEvent.focus(text);
    fireEvent.change(text, { target: { value: `${stored} ${LONG}`.slice(0, 20000) } });
    fireEvent.blur(text);
    await waitFor(() => expect(book.read(id).lines[0]?.description).toBe(`${stored} ${LONG}`.slice(0, 20000)));
  });
});
