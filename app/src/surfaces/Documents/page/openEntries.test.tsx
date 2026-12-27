/**
 * What is typed is open until the engine confirmed it, and whoever leaves, issues or switches asks the same place.
 * Against the real engine. Invented data only.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient } from '../../../lib/client';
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
  vi.unstubAllGlobals();
});

/** The app's own kind of router: only there a page can hold somebody who leaves it. */
function show(book: EngineBook, path: string) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <Link to="/anderswo">Anderswo</Link>
              <Outlet />
            </PrefsProvider>
          </WorkspaceProvider>
        ),
        children: [
          { path: '/documents/*', element: <DocumentsSurface /> },
          { path: '*', element: <p>weg</p> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  const page = render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...page, router };
}
const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const last = () => screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' });
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const retype = async (label: string, text: string) => {
  const at = (await screen.findByLabelText(label)) as HTMLInputElement;
  await userEvent.clear(at);
  if (text !== '') await userEvent.type(at, text);
  await userEvent.tab();
  return at;
};
const phone = () => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('760'), addEventListener: () => undefined, removeEventListener: () => undefined }));

describe('an entry is open until the engine confirmed it', () => {
  it('a refused quantity says why at its own field, through other acts, until it is corrected', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await retype('Menge, Position 1', '-3');
    await screen.findByText('Eine Menge unter null geht nicht.');
    expect(screen.getByRole('button', { name: '1 nicht gespeichert' })).toBeInTheDocument();
    await userEvent.type(await last(), 'Anfahrt{Tab}');
    await waitFor(() => expect(book.read(id).lines).toHaveLength(2));
    expect(screen.getByText('Eine Menge unter null geht nicht.')).toBeInTheDocument();
    expect(field('Menge, Position 1')).toHaveAttribute('aria-invalid', 'true');
    await retype('Menge, Position 1', '4');
    await waitFor(() => expect(book.read(id).lines[0]?.quantityMilli).toBe(4000));
    await waitFor(() => expect(screen.queryByRole('button', { name: '1 nicht gespeichert' })).toBeNull());
    expect(screen.queryByText('Eine Menge unter null geht nicht.')).toBeNull();
  });

  it('an emptied quantity says what is missing, and Ausstellen leads there', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const at = await retype('Menge, Position 1', '');
    await screen.findByText('Menge fehlt');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(document.activeElement).toBe(at));
    expect(screen.queryByRole('dialog', { name: /ausstellen/i })).toBeNull();
  });

  it('words in the last line become a line when Ausstellen is pressed, and its price is asked for', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Anfahrt nach Bern']));
    await waitFor(() => expect(document.activeElement).toBe(field('Preis, Position 2')));
    expect(screen.queryByRole('dialog', { name: /ausstellen/i })).toBeNull();
  });

  it('the other editor opens only when everything is stored; until then the page leads to what is not', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const at = await retype('Preis, Position 1', '-50');
    await screen.findByText('Ein Preis unter null geht nicht.');
    await userEvent.click(await screen.findByRole('button', { name: /Ansicht anpassen/ }));
    await userEvent.click(within(await screen.findByRole('radiogroup', { name: 'Beleg-Editor' })).getByRole('radio', { name: 'Bisherig' }));
    await waitFor(() => expect(document.activeElement).toBe(at));
    expect(at.value).toBe('-50');
    expect(screen.queryByRole('button', { name: 'Entwurf speichern' })).toBeNull();
    await retype('Preis, Position 1', '50');
    await screen.findByRole('button', { name: 'Entwurf speichern' });
    expect(book.read(id).lines[0]?.unitPriceMinor).toBe(5000);
  });

  it('on a phone the closed position says it too, and the chip opens it', async () => {
    phone();
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const line = await screen.findByRole('button', { name: /^Montage/, expanded: false });
    await userEvent.click(line);
    await retype('Preis, Position 1', '-50');
    await screen.findByText('Ein Preis unter null geht nicht.');
    await userEvent.click(line);
    expect(screen.queryByLabelText('Preis, Position 1')).toBeNull();
    expect(screen.getByText('Ein Preis unter null geht nicht.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '1 nicht gespeichert' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Dorthin/ }));
    await waitFor(() => expect(document.activeElement).toBe(field('Preis, Position 1')));
  });
});

describe('on a phone', () => {
  it('a closed position keeps the word of a day, and the chip opens it again', async () => {
    phone();
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const line = await screen.findByRole('button', { name: /^Montage/, expanded: false });
    await userEvent.click(line);
    await retype('Leistungsdatum, Position 1', '31.02.2026');
    await userEvent.click(line);
    expect(screen.queryByLabelText('Leistungsdatum, Position 1')).toBeNull();
    expect(screen.getByText(/«31\.02\.2026» ist kein Datum/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '1 nicht gespeichert' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Dorthin/ }));
    await waitFor(() => expect(document.activeElement).toBe(field('Leistungsdatum, Position 1')));
    expect(field('Leistungsdatum, Position 1').value).toBe('31.02.2026');
  });
});

describe('leaving the page', () => {
  it('stores the words of the last line and goes', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const { router } = show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern');
    act(() => void router.navigate('/anderswo'));
    await screen.findByText('weg');
    expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Anfahrt nach Bern']);
  });

  it('asks about what cannot be stored; staying leads to it, letting go leaves', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const at = await retype('Preis, Position 1', '-50');
    await screen.findByText('Ein Preis unter null geht nicht.');
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Weiter bearbeiten' }));
    await waitFor(() => expect(document.activeElement).toBe(at));
    expect(at.value).toBe('-50');
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Verwerfen/ }));
    await screen.findByText('weg');
    expect(book.read(id).lines[0]?.unitPriceMinor).toBe(10000);
  });

  it('does not hold a new document that takes its address', async () => {
    const book = engineBook();
    const { router } = show(book, '/documents/new-invoice');
    await userEvent.type(await last(), 'Montage{Tab}');
    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/documents\/(?!new)/));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a deleted draft asks nothing and stores nothing more', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const { router } = show(book, `/documents/${id}`);
    await retype('Preis, Position 1', '-50');
    await screen.findByText('Ein Preis unter null geht nicht.');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Entwurf löschen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Löschen' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/documents'));
    expect(screen.queryByRole('button', { name: 'Weiter bearbeiten' })).toBeNull();
  });
});

describe('over a connection that does not answer', () => {
  it('leaving says so after a moment; staying keeps everything, going leaves it to the last tries', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const { router } = show(book, `/documents/${id}`);
    book.then('document_edit', 'hold');
    await retype('Preis, Position 1', '50');
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const ask = await screen.findByRole('alertdialog', {}, { timeout: 5000 });
    expect(ask.textContent).toContain('noch nicht gespeichert');
    await userEvent.click(within(ask).getByRole('button', { name: 'Weiter bearbeiten' }));
    expect(router.state.location.pathname).toBe(`/documents/${id}`);
    expect(screen.getByText('Das Speichern dauert länger als sonst.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Trotzdem gehen' }));
    await screen.findByText('weg');
    act(() => book.release());
  }, 15000);

  it('the answer comes while the question stands: the page is left without it', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    book.then('document_edit', 'hold');
    await retype('Preis, Position 1', '50');
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await screen.findByRole('alertdialog', {}, { timeout: 5000 });
    act(() => book.release());
    await screen.findByText('weg');
  }, 15000);
});

describe('another window comes to the front', () => {
  const lookElsewhere = (at: HTMLElement) => act(() => void at.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  it('the words of the last line are no line for that; a press elsewhere on the page makes them one', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const line = await last();
    await userEvent.type(line, 'Rad');
    lookElsewhere(line);
    await act(() => new Promise<void>((r) => setTimeout(r, 200)));
    expect(book.read(id).lines).toHaveLength(1);
    expect((line as HTMLTextAreaElement).value).toBe('Rad');
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await userEvent.click(field('Menge, Position 1'));
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Rad']));
  });

  it('a day half typed is not judged for that', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const day = await screen.findByLabelText('Datum');
    await userEvent.clear(day);
    await userEvent.type(day, '01.1');
    lookElsewhere(day);
    expect(day).not.toHaveAttribute('aria-invalid');
    await userEvent.tab();
    expect(day).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('a day', () => {
  it('Escape brings the stored one back; the calendar takes the place of what was typed', async () => {
    const book = engineBook();
    const id = book.draft([montage], { supplyDate: '2026-12-01' });
    show(book, `/documents/${id}`);
    const day = (await screen.findByLabelText('Datum')) as HTMLInputElement;
    await userEvent.clear(day);
    await userEvent.type(day, '31.02.2026{Enter}');
    expect(screen.getByRole('button', { name: '1 nicht gespeichert' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(day.value).toBe('01.12.2026');
    expect(screen.queryByRole('button', { name: /nicht gespeichert/ })).toBeNull();
    await userEvent.clear(day);
    await userEvent.type(day, '31.02.2026');
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(day).not.toHaveAttribute('aria-invalid');
    await userEvent.click(within(await screen.findByRole('dialog', { name: /Kalender/ })).getByText('15'));
    await waitFor(() => expect(book.read(id).document.supplyDate).toBe('2026-12-15'));
    await waitFor(() => expect(day.value).toBe('15.12.2026'));
  });
});

describe('what goes to another verb', () => {
  const ready = (book: EngineBook) => book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' } } });
  it('an account number typed in the popup is asked about, and the page leads back to it', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await userEvent.type(await screen.findByLabelText(/IBAN/), 'CH93 0076');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByLabelText(/IBAN/)).toBeNull());
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Weiter bearbeiten' }));
    expect(((await screen.findByLabelText(/IBAN/)) as HTMLInputElement).value).toBe('CH93 0076');
    await userEvent.clear(screen.getByLabelText(/IBAN/));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('link', { name: 'Anderswo' }));
    await screen.findByText('weg');
  });

  it('a new customer on their way: Ausstellen waits for them', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: /^Kunde: Muster AG/ }));
    book.then('create_contact', 'hold');
    await userEvent.type(await screen.findByRole('combobox', { name: /suchen/i }), 'Beispiel GmbH');
    await userEvent.click(screen.getByRole('option', { name: /Beispiel GmbH/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await act(() => new Promise<void>((r) => setTimeout(r, 200)));
    expect(screen.queryByRole('dialog', { name: /ausstellen/i })).toBeNull();
    act(() => book.release());
    await screen.findByRole('dialog', { name: /ausstellen/i });
    expect(book.read(id).document.contactId).not.toBe(book.contactId);
  });
});

describe('the cursor after Ausstellen', () => {
  const pressIssue = async (before?: () => void) => {
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    const go = within(popup).getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(go).toBeEnabled());
    before?.();
    await userEvent.click(go);
    return go;
  };
  it('stands on the words that say so, also when they come after a slow reading', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    // The popup reads the customer when it opens; the slow reading is the one of the issued page.
    await pressIssue(() => book.then('get_contact', 'hold'));
    await waitFor(() => expect(book.held()).toBe(1));
    expect(document.querySelector('.beleg-ack')).toBeNull();
    act(() => book.release());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.beleg-ack')));
  });

  it('refused, it is back in the popup', async () => {
    const book = engineBook();
    // With an address to send to, the popup has a second act and a word about it before the first.
    book.must('update_contact', { contactId: book.contactId, patch: { email: 'post@muster.example' } });
    const id = book.draft([montage]);
    let answer = () => undefined as void;
    const slow = { ...book, transport: (async (verb: string, input: Record<string, unknown>) => {
      if (verb !== 'issue_invoice') return book.transport(verb, input);
      await new Promise<void>((r) => { answer = r; });
      return { status: 422, body: { ok: false, error: 'period_locked' } };
    }) as EngineBook['transport'] };
    show(slow, `/documents/${id}`);
    const go = await pressIssue();
    await waitFor(() => expect(go).toBeDisabled());
    // A browser takes the cursor from a button that is switched off; here it is taken by hand.
    act(() => go.blur());
    expect(document.activeElement).toBe(document.body);
    act(() => answer());
    await waitFor(() => expect(document.activeElement).toBe(go));
  });
});

describe('words whose place is gone', () => {
  it('typed into a line an agent removed: they stay on the page and go into a new line', async () => {
    const book = engineBook();
    const id = book.draft([montage, { ...montage, description: 'Rohr' }]);
    show(book, `/documents/${id}`);
    const at = (await screen.findByLabelText('Beschreibung, Position 2')) as HTMLTextAreaElement;
    book.other(id, [{ op: 'line_remove', lineId: book.read(id).lines[1]!.id }]);
    await userEvent.type(at, ' verzinkt, 22 mm');
    await userEvent.tab();
    await userEvent.click(await screen.findByRole('button', { name: '1 nicht gespeichert' }));
    const left = await screen.findByRole('list', { name: 'Nicht gespeichert' });
    expect(left.textContent).toContain('Rohr verzinkt, 22 mm');
    expect(within(left).queryByRole('button', { name: /^Dorthin/ })).toBeNull();
    await userEvent.click(within(left).getByRole('button', { name: 'In eine neue Position nehmen' }));
    await waitFor(() => expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Rohr verzinkt, 22 mm']));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Nicht gespeichert' })).toBeNull());
  });

  it('typed while someone else issued the document: the page waits until they were seen', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern');
    book.must('issue_invoice', { invoiceId: id });
    await userEvent.tab();
    await userEvent.click(await screen.findByRole('button', { name: '1 nicht gespeichert' }));
    const left = await screen.findByRole('list', { name: 'Nicht gespeichert' });
    expect(left.textContent).toContain('Anfahrt nach Bern');
    expect(within(left).queryByRole('button', { name: 'In eine neue Position nehmen' })).toBeNull();
    await userEvent.click(within(left).getByRole('button', { name: /^Verwerfen/ }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Nicht gespeichert' })).toBeNull());
    await waitFor(() => expect(screen.queryByLabelText('Preis, Position 1')).toBeNull());
  });
});

describe('the store', () => {
  it('a refused text is asked once more by flush, and never counts as stored', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
    await store.load();
    const lineId = store.get().view!.lines[0]!.id;
    store.enter('p', '100.00');
    store.type('p', '-50', () => [{ op: 'line_set', lineId, fields: { unitPriceMinor: -5000 } }]);
    store.leave('p');
    expect(store.hasOpen()).toBe(true);
    expect(await store.flush()).toBe(false);
    expect(store.open()).toMatchObject([{ key: 'p', why: 'refused' }]);
    await store.edit([{ op: 'set', fields: { notes: 'x' } }]);
    expect(store.open()).toMatchObject([{ key: 'p', text: '-50', why: 'refused' }]);
    const asked = book.count('document_edit');
    expect(await store.flush()).toBe(false);
    expect(book.count('document_edit')).toBe(asked + 1);
    store.close();
  });

  it('refused words of the last line come back to it; typed over meanwhile they are kept beside it', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
    await store.load();
    const bad = () => [{ op: 'line_add', line: { description: 'x', quantityMilli: -1000 } }];
    store.type('last', 'Erste', bad, 'words');
    await store.edit(bad(), 'last');
    expect(store.get().entries.last).toMatchObject({ text: 'Erste', why: 'refused' });
    const second = store.edit(bad(), 'last');
    expect(store.get().entries.last).toBeUndefined();
    store.type('last', 'Zweite', bad, 'words');
    await second;
    expect(store.get().entries.last).toMatchObject({ text: 'Zweite', why: null });
    expect(store.open().map((e) => [e.text, e.why])).toEqual([['Erste', 'refused'], ['Zweite', null]]);
    store.close();
  });
});
