/**
 * Everything the engine tells reaches the person: every warning code a draft or an issue can answer is decided on, and
 * the ones that ask for something offer it. Against the real engine. Invented data only.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { CATALOG, I18nProvider, type Messages } from '../../../i18n';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook, type Row } from './draftHarness';
import type { PageLine } from './draftTypes';
import { refusalWords } from './refusal';
import { issuedWords, NOT_WARNINGS, notesOf, WHERE } from './tell';
import { openInUnit } from './useOrderOpen';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

function show(book: EngineBook, path: string) {
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
const montage = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };
const last = () => screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' });
const retype = async (label: string, text: string) => {
  const at = (await screen.findByLabelText(label)) as HTMLInputElement;
  await userEvent.clear(at);
  await userEvent.type(at, text);
  await userEvent.tab();
  return at;
};
const popup = () => screen.findByRole('dialog', { name: /ausstellen/i });
const press = async () => {
  const go = within(await popup()).getByRole('button', { name: 'Ausstellen' });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
};
const free = (book: EngineBook) => book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
/** The draft of an invoice made from an accepted quote. */
const fromQuote = (book: EngineBook) => {
  const quoteId = (book.must('quotes_create', { contactId: book.contactId, lines: [montage] }).document as Row).id;
  book.must('quotes_send', { quoteId });
  book.must('quotes_accept', { quoteId });
  return (book.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document as Row).id as string;
};

/** What the company asks before an invoice goes out (D346): one sentence each, wherever it is said. */
const ASKED = ['due_before_issue', 'supply_date_far', 'possible_duplicate', 'reference_missing', 'cost_centre_missing', 'price_change_unexplained'];

describe('every refusal of a line has words', () => {
  /** Never met with a press of this page: ids and factors it does not send, and the open price, which has its own chip. */
  const NEVER = ['invalid_input', 'line_id_unknown', 'line_without_price', 'invalid_reference'];
  const core = resolve(process.cwd(), '..', 'src', 'core', 'sales');
  const codes = new Set(['lineFill.ts', 'lineWriter.ts', 'documentEdit.ts', 'documentParts.ts', 'lineGuards.ts'].filter((f) => existsSync(join(core, f))).flatMap((f) => [...readFileSync(join(core, f), 'utf8').matchAll(/\b(?:err|refuse)\(\s*'([a-z_]+)'/g)].map((m) => m[1] as string)));

  it('and none reaches a person in the engine\'s own English', () => {
    expect(codes).toContain('currency_mismatch');
    const english = 'the engine says this in English';
    for (const messages of Object.values(CATALOG)) {
      const t = ((key: string, params?: Record<string, unknown>) => key.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], messages) ?? `${key} ${JSON.stringify(params)}`) as Parameters<typeof refusalWords>[0];
      expect([...codes].filter((error) => !NEVER.includes(error) && refusalWords(t, { ok: false, error, reason: english }).includes('{reason}'))).toEqual([]);
    }
  });
});

describe('every code of the engine is decided on', () => {
  const core = resolve(process.cwd(), '..', 'src', 'core');
  const files = readdirSync(core, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ f, text: readFileSync(join(core, f), 'utf8') }));
  // The sales documents, whoever hooks into their lines, and the module the credit note asks.
  const hooked = new Set(files.filter((x) => /\bregisterDraftLineHook\(\{/.test(x.text)).map((x) => x.f.split('/')[0]));
  const read = files.filter((x) => x.f.startsWith('sales/') || hooked.has(x.f.split('/')[0]) || x.f === 'assets/invoiceClearing.ts');
  const constants = new Map(read.flatMap((x) => [...x.text.matchAll(/const ([A-Z][A-Z_]+)(?:: [^=]+)? = '([a-z_]+)'/g)].map((m) => [m[1], m[2]] as const)));
  const codes = new Set(read.flatMap((x) => [...x.text.matchAll(/\bcode: (?:'([a-z]+(?:_[a-z]+)+|unknown)'|([A-Z][A-Z_]+)\b)/g)].map((m) => m[1] ?? constants.get(m[2] ?? '') ?? `${m[2]} in ${x.f}`)));

  it('finds them in the engine', () => {
    expect(hooked).toContain('billing');
    for (const known of ['order_reduced', 'exceeds_order', 'time_released', 'agreed_price_differs', 'uncoded_line_not_in_vat_return', 'price_rounded']) expect(codes).toContain(known);
  });

  it('and none is undecided', () => {
    expect([...codes].filter((c) => WHERE[c] === undefined && !NOT_WARNINGS.has(c))).toEqual([]);
  });

  it('what is said has words in both languages', () => {
    const at = (tree: Messages, key: string) => key.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], tree);
    const own = (code: string, place: string) => (place === 'toast' ? [`beleg.told.${code}`] : place === 'note' ? [`beleg.note.${code}.text`, `beleg.note.${code}.tip`] : place === 'paper' ? [`beleg.paper.${code}`] : code === 'agreed_price_differs' ? ['beleg.issued.quote', 'beleg.issued.agreed'] : ASKED.includes(code) ? [`invoice.issue.ask.${code}`] : [`beleg.issued.${code}`]);
    const keys = Object.entries(WHERE).flatMap(([code, where]) => (Array.isArray(where) ? where.flatMap((place) => own(code, place as string)) : []));
    for (const lang of ['de-CH', 'en'] as const) expect(keys.filter((k) => typeof at(CATALOG[lang], k) !== 'string')).toEqual([]);
  });
});

describe('a price that differs asks for a reason', () => {
  it('from a quote: the sentence names the quote, a press without a reason goes to the field, with one it is booked', async () => {
    const book = engineBook();
    free(book);
    book.must('settings_set', { key: 'documents.agreed_price_differs', value: 'reason' });
    const id = fromQuote(book);
    show(book, `/documents/${id}`);
    await retype('Preis, Position 1', '90');
    await waitFor(() => expect(book.read(id).lines[0]?.unitPriceMinor).toBe(9000));
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await press();
    const at = await screen.findByText(/Weicht von der Offerte ab/);
    expect((await popup()).textContent).toContain('Position 1: Preis 90.00 statt 100.00');
    expect(at.textContent).not.toContain('Auftrag');
    const asked = book.count('issue_invoice');
    await press();
    const reason = within(await popup()).getByLabelText('Grund');
    expect(document.activeElement).toBe(reason);
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(book.count('issue_invoice')).toBe(asked);
    await userEvent.type(reason, 'Mündlich vereinbart');
    await press();
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
    expect(book.asked.filter((a) => a.verb === 'issue_invoice').pop()?.input.overrideReason).toBe('Mündlich vereinbart');
  });

  it('as the setting begins, on «nennen», it is issued and said on the issued document, where the cursor now is', async () => {
    const book = engineBook();
    free(book);
    const id = fromQuote(book);
    show(book, `/documents/${id}`);
    await retype('Preis, Position 1', '90');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await press();
    await screen.findByText(/ist ausgestellt\./);
    expect(document.activeElement?.textContent).toContain('ist ausgestellt.');
    expect(document.activeElement?.textContent).toContain('Anders als in der Offerte: Position 1: Preis 90.00 statt 100.00');
  });

  it('in the classic editor too', async () => {
    const book = engineBook();
    free(book);
    book.must('settings_set', { key: 'documents.agreed_price_differs', value: 'reason' });
    book.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    const id = fromQuote(book);
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: book.read(id).lines[0]!.id, fields: { unitPriceMinor: 9000 } }] });
    show(book, `/documents/${id}`);
    const go = await screen.findByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    const dialog = await screen.findByRole('alertdialog');
    const confirm = () => userEvent.click(within(dialog).getByRole('button', { name: /^Ausstellen/ }));
    await confirm();
    await userEvent.type(await within(dialog).findByLabelText('Grund'), 'Mündlich vereinbart');
    await confirm();
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });
});

describe('what the company asks before an invoice goes out', () => {
  it('set to «nennen» it is issued and said on the issued document', async () => {
    const book = engineBook();
    free(book);
    book.must('settings_set', { key: 'invoices.cost_centre_required', value: 'warn' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
    await press();
    await screen.findByText(/ist ausgestellt\./);
    expect(document.activeElement?.textContent).toContain('Kostenstelle fehlt auf Position 1.');
  });

  it('with a reason that was asked for it is not said again', () => {
    const t = ((key: string) => key) as Parameters<typeof issuedWords>[0];
    const asked = ASKED.map((code) => ({ code, dates: [{ position: null, date: '2026-07-01' }], lines: [{ position: 1 }] }));
    expect(issuedWords(t, asked, String)).toEqual(ASKED.map((code) => `invoice.issue.ask.${code}`));
    expect(issuedWords(t, asked.map((w) => ({ ...w, overrideReason: 'telefonisch' })), String)).toEqual([]);
  });
});

describe('what is still open of an order', () => {
  const line = (openMilli: number, quantityMilli: number, num: number | null = null) => ({ itemId: 'i', quantityMilli, unitNum: num, unitDen: num === null ? null : 1, source: { kind: 'order', id: 'o', number: 'A-1', openMilli } }) as unknown as PageLine;
  it('is counted in the unit of the line, exactly', () => {
    const pieces = [{ itemId: 'i' }];
    const boxes = [{ itemId: 'i', unitNum: 12, unitDen: 1 }];
    expect(openInUnit(line(24000, 1000, 12), pieces)).toEqual({ openMilli: 2000, than: 'under' });
    expect(openInUnit(line(24000, 2000, 12), pieces)).toEqual({ openMilli: 2000, than: 'same' });
    expect(openInUnit(line(2000, 24000), boxes)).toEqual({ openMilli: 24000, than: 'same' });
    expect(openInUnit(line(2000, 25000), boxes)).toEqual({ openMilli: 24000, than: 'over' });
    expect(openInUnit(line(8000, 667, 12), pieces)).toEqual({ openMilli: 666, than: 'over' });
  });
  it('is not said where the order holds the article in two units, or was not read', () => {
    expect(openInUnit(line(1000, 1000), [{ itemId: 'i' }, { itemId: 'i', unitNum: 12, unitDen: 1 }])).toBeNull();
    expect(openInUnit(line(1000, 1000), undefined)).toBeNull();
  });

  it('stands on a line billed in boxes', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    book.must('settings_set', { key: 'items.units', value: 'on' });
    const itemId = book.item('Mineral', 100, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
    const salesOrderId = ((book.must('sales_order_create', { contactId: book.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli: 24000, unitPriceMinor: 100, taxCode: 'UST81' }] }) as Row).salesOrder as Row).id as string;
    book.must('sales_order_confirm', { salesOrderId });
    const id = book.must('sales_order_invoice', { salesOrderId }).invoiceId as string;
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: book.read(id).lines[0]!.id, fields: { unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200 } }] });
    show(book, `/documents/${id}`);
    await screen.findByText('offen 2');
    await retype('Menge, Position 1', '3');
    await screen.findByRole('button', { name: '1 über Auftrag' });
  });
});

describe('notes and first answers', () => {
  it('a note on a line is still there after a reload, until the line is touched', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'items.units', value: 'on' });
    const itemId = book.item('Mineral', 100, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
    const id = book.draft([{ itemId, fillFromItem: true, quantityMilli: 1000 }]);
    const first = show(book, `/documents/${id}`);
    await retype('Preis, Position 1', '7.77');
    await waitFor(() => expect(book.read(id).lines[0]?.unitPriceMinor).toBe(777));
    await userEvent.click(screen.getByRole('combobox', { name: 'Einheit, Position 1' }));
    await userEvent.click(await screen.findByRole('option', { name: /box/i }));
    const note = await waitFor(() => {
      const at = document.querySelector('[data-note]');
      if (at === null) throw new Error('no note');
      return at.textContent as string;
    });
    first.unmount();
    show(book, `/documents/${id}`);
    await screen.findByText(note);
    await retype('Preis, Position 1, von Hand', '5');
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  it('a date moved over the day a box changes says what a box holds now, and takes the new price', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'items.units', value: 'on' });
    const itemId = book.item('Mineral', 100, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
    book.must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, validFrom: '2024-02-01' });
    const id = book.draft([{ itemId, unit: 'box', fillFromItem: true, quantityMilli: 1000 }], { supplyDate: '2024-01-20' });
    expect(book.read(id).lines[0]?.unitPriceMinor).toBe(1200);
    show(book, `/documents/${id}`);
    await retype('Datum', '10.02.2024');
    await screen.findByText('neue Grösse');
    expect(book.read(id).lines[0]).toMatchObject({ unitNum: 10, unitPriceMinor: 1000 });
    expect(notesOf(((k: string, p: Record<string, string>) => `${k} ${JSON.stringify(p)}`) as never, { repriced: [], priceConverted: [], priceKept: [], warnings: [{ code: 'unit_factor_moved', lines: [{ lineId: 'l', unit: 'box', from: { num: 12, den: 1 }, to: { num: 5, den: 2 } }] }] } as never, String).l?.tip).toContain('"unit":"box","before":"12","now":"2.5"');
  });

  it('what the answer to the very first entry tells is said', async () => {
    const book = engineBook();
    show(book, '/documents/new-invoice');
    const at = await last();
    book.tell('document_edit', { code: 'order_released', count: 1 });
    await userEvent.type(at, 'Montage{Tab}');
    await screen.findByText('Der Auftrag ist wieder offen');
  });

  it('on a phone a new line offers its place, and the press asks where to', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('760'), addEventListener: () => undefined, removeEventListener: () => undefined }));
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt{Enter}');
    await screen.findByText('Position 2 dazu');
    await userEvent.click(screen.getByRole('button', { name: 'Verschieben' }));
    await screen.findByText('Anfahrt: wohin?');
    await userEvent.click(screen.getByRole('button', { name: /Hierhin, vor|Hierhin, zuoberst/ }));
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Anfahrt', 'Montage']));
  });
});
