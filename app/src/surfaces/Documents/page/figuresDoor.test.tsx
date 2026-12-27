/**
 * One door for the document's answers, one place for the figures: an older answer never replaces a newer one, and
 * nothing is booked without the figures of exactly that version on screen. Against the real engine. Invented data only.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook } from './draftHarness';
import { DraftStore } from './draftStore';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

function show(book: EngineBook, path: string, transport: Transport = book.transport) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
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
const open = async (book: EngineBook) => {
  const id = book.draft([montage]);
  const store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
  await store.load();
  return { id, store, lineId: store.get().view!.lines[0]!.id };
};
const popup = () => screen.findByRole('dialog', { name: /ausstellen/i });

describe('an older answer never replaces a newer one', () => {
  it('a slow second reading, whoever asked for it', async () => {
    const book = engineBook();
    const { store, lineId } = await open(book);
    for (const read of ['load', 'reload'] as const) {
      book.then('get_document', 'hold');
      const slow = store[read]();
      await Promise.resolve();
      await store.edit([{ op: 'line_set', lineId, fields: { quantityMilli: read === 'load' ? 5000 : 6000 } }]);
      book.release();
      await slow;
      expect(store.get().view!.lines[0]!.quantityMilli).toBe(read === 'load' ? 5000 : 6000);
    }
    store.close();
  });

  it('a slow reading of the draft does not bring back an issued document as one', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const { id, store } = await open(book);
    book.then('get_document', 'hold');
    const slow = store.check();
    await Promise.resolve();
    book.must('issue_invoice', { invoiceId: id });
    await store.reload();
    expect(store.get().view!.document.status).toBe('issued');
    book.release();
    await slow;
    expect(store.get().view!.document.status).toBe('issued');
    store.close();
  });

  it('an answer let go keeps the steps to take back', async () => {
    const book = engineBook();
    const { store, lineId } = await open(book);
    book.then('get_document', 'hold');
    const slow = store.check();
    await Promise.resolve();
    await store.edit([{ op: 'line_set', lineId, fields: { quantityMilli: 5000 } }]);
    book.release();
    await slow;
    expect(store.get().others.at).toBe(0);
    await store.undo();
    expect(store.get().view!.lines[0]!.quantityMilli).toBe(1000);
    store.close();
  });
});

describe('the figures', () => {
  it('one lost answer is asked again: the new total comes without another entry', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await waitFor(() => expect(screen.getByTestId('beleg-total').textContent).toContain('108.10'));
    book.then('document_sheet', 'cut');
    const quantity = screen.getByLabelText('Menge, Position 1');
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '2{Enter}');
    await waitFor(() => expect(screen.getByTestId('beleg-total').textContent).toContain('216.20'), { timeout: 3000 });
    expect(screen.queryByText(/gerade nicht lesbar/)).toBeNull();
  });

  it('while they stay out the page says so and Ausstellen books nothing; when they are back it does', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    let out = true;
    show(book, `/documents/${id}`, async (verb, input) => (out && verb === 'document_sheet' ? { status: 0, body: { ok: false, error: 'transport_error' } } : book.transport(verb, input)));
    expect((await screen.findAllByText(/gerade nicht lesbar/, undefined, { timeout: 3000 })).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const go = within(await popup()).getByRole('button', { name: 'Ausstellen' });
    expect(go).toBeDisabled();
    expect((await popup()).textContent).toContain('gerade nicht lesbar');
    out = false;
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });

  it('a person who may not read them keeps the sentence for that, and may issue', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, async (verb, input) => (verb === 'document_sheet' ? { status: 403, body: { ok: false, error: 'permission_denied' } } : book.transport(verb, input)));
    await screen.findByLabelText('Preis, Position 1');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    expect((await popup()).textContent).toContain('Bucht die Beträge, die TILL beim Ausstellen rechnet');
    expect(screen.queryByText(/gerade nicht lesbar/)).toBeNull();
    await userEvent.click(within(await popup()).getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });

  it('issued, but the answer was lost and a reading saw it first: the page goes on to the issued invoice', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, async (verb, input) => {
      const res = await book.transport(verb, input);
      if (verb !== 'issue_invoice') return res;
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 300));
      return { status: 0, body: { ok: false, error: 'transport_error' } };
    });
    await screen.findByLabelText('Preis, Position 1');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const go = within(await popup()).getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await waitFor(() => expect(screen.queryByLabelText('Preis, Position 1')).toBeNull(), { timeout: 3000 });
    expect(book.read(id).document.status).toBe('issued');
    expect(book.count('issue_invoice')).toBe(1);
  });
});
