/**
 * One way to the engine, one list of what is not stored, and the room the page has. Against the real engine. Invented
 * data only.
 */
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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
import type { EditOp } from './draftTypes';
import { DESCRIPTION_MIN, roomBeside, rowsAt, sideWidth } from './room';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

function show(book: EngineBook, path: string) {
  return render(
    <StrictMode>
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
      </TillClientProvider>
    </StrictMode>,
  );
}
const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const set = (fields: Record<string, unknown>) => (): EditOp[] => [{ op: 'set', fields }];
const store = (book: EngineBook, id: string | null = null, kind = 'invoice') => new DraftStore(new TillClient(book.transport), book.workspaceId, id, kind);
const press = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const list = async () => {
  await press(/nicht gespeichert$/);
  return screen.getByRole('list', { name: 'Nicht gespeichert' });
};
const type = async (label: string, text: string) => {
  const at = await screen.findByLabelText(label);
  await userEvent.clear(at);
  if (text !== '') await userEvent.type(at, text);
  await userEvent.tab();
};
const chip = () => screen.queryByRole('button', { name: /nicht gespeichert$/ });

describe('a new document', () => {
  it('is made bare, and its first entry goes the way of every other', async () => {
    const book = engineBook();
    const s = store(book);
    await s.load();
    s.type('set:title', 'Umbau', (text) => set({ title: text })(), 'left');
    s.leave('set:title');
    expect(await s.flush()).toBe(true);
    const made = book.asked.filter((a) => a.verb === 'create_document').map((a) => Object.keys(a.input).sort());
    expect(made).toEqual([['idempotencyKey', 'type', 'workspaceId']]);
    expect(book.read(s.documentId as string).document.title).toBe('Umbau');
    s.close();
  });

  it('a refused first entry stays with its reason, and the draft has its address', async () => {
    const book = engineBook();
    const s = store(book, null, 'quote');
    await s.load();
    await s.choose('set:validUntil', set({ validUntil: '2020-01-01' })(), 'Gültig bis', '01.01.2020');
    expect(s.documentId).not.toBeNull();
    expect(s.open()).toMatchObject([{ key: 'set:validUntil', text: '01.01.2020', why: 'refused', error: { error: 'validity_in_past' } }]);
    expect(book.documents()).toBe(1);
    s.close();
  });

  it.each(['hold', 'lose', 'cut'] as const)('two first entries at once, the answer of the making %s: one draft with both', async (how) => {
    const book = engineBook();
    const s = store(book);
    await s.load();
    book.then('create_document', how);
    const both = [s.choose('set:title', set({ title: 'Umbau' })(), 'Titel', 'Umbau'), s.choose('set:reference', set({ reference: 'P-7' })(), 'Kundenreferenz', 'P-7')];
    if (how === 'hold') {
      await waitFor(() => expect(book.held()).toBe(1));
      book.release();
    } else {
      await new Promise((r) => setTimeout(r, 30));
      s.retryNow();
    }
    await Promise.all(both);
    await waitFor(() => expect(s.open()).toEqual([]));
    expect(book.documents()).toBe(1);
    expect(book.read(s.documentId as string).document).toMatchObject({ title: 'Umbau', reference: 'P-7' });
    s.close();
  });

  it('mounted twice, it is one draft', async () => {
    const book = engineBook();
    show(book, '/documents/new');
    await userEvent.type(await screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' }), 'Montage{Tab}');
    await screen.findByLabelText('Preis, Position 1');
    expect(book.documents()).toBe(1);
  });
});

describe('another kind of document', () => {
  const kind = async (name: string) => {
    await userEvent.click(await screen.findByRole('combobox', { name: 'Typ' }));
    await userEvent.click(await screen.findByRole('option', { name }));
  };
  const due = async (text: string) => {
    await userEvent.click(await screen.findByRole('button', { name: /^Fällig/ }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Eigenes Datum' }), text);
    await userEvent.tab();
  };
  it('Fällig and Gültig bis say the same: the own date goes along, under its new name, there and back', async () => {
    show(engineBook(), '/documents/new');
    await due('31.02.2027');
    await kind('Offerte');
    const row = within(await list()).getByRole('listitem');
    expect([row.dataset.entry, row.querySelector('.beleg-open-name')?.textContent, row.querySelector('.beleg-open-text')?.textContent]).toEqual(['set:validUntil', 'Gültig bis', '31.02.2027']);
    await kind('Rechnung');
    expect(within(await list()).getByRole('listitem').dataset.entry).toBe('set:dueDate');
  });
  it('an order has no such date: the words stay in the list, without a way there and with one out', async () => {
    show(engineBook(), '/documents/new');
    await due('31.02.2027');
    await kind('Auftrag');
    await press('Ausstellen');
    const row = within(screen.getByRole('list', { name: 'Nicht gespeichert' })).getByRole('listitem');
    expect(row.textContent).toContain('31.02.2027');
    expect(within(row).queryByRole('button', { name: /^Dorthin/ })).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: /^Verwerfen/ }));
    await waitFor(() => expect(chip()).toBeNull());
  });
});

describe('the list', () => {
  it('names every entry, says what was typed and why, and keeps the cursor while one after the other goes', async () => {
    const book = engineBook();
    show(book, `/documents/${book.draft([montage])}`);
    await type('Preis, Position 1', '-50');
    await type('Menge, Position 1', '');
    const rows = within(await list()).getAllByRole('listitem');
    expect(rows.map((r) => ['name', 'text', 'why'].map((c) => r.querySelector(`.beleg-open-${c}`)?.textContent))).toEqual([
      ['Preis, Position 1', '-50', 'Ein Preis unter null geht nicht.'],
      ['Menge, Position 1', '', expect.stringMatching(/Menge/)],
    ]);
    await userEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: /^Verwerfen/ }));
    expect(screen.getByRole('dialog', { name: 'Nicht gespeichert' })).toContainElement(document.activeElement as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: /^Verwerfen/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Nicht gespeichert' })).toBeNull());
    expect((screen.getByLabelText('Preis, Position 1') as HTMLInputElement).value).toBe('100.00');
    expect(document.activeElement).not.toBe(document.body);
  });
  it('a line taken out with a text in it: the text is in the list', async () => {
    const book = engineBook();
    show(book, `/documents/${book.draft([montage, { ...montage, description: 'Rohr' }])}`);
    await type('Preis, Position 2', '-50');
    await press('Position 2 entfernen');
    await waitFor(() => expect(screen.queryByLabelText('Preis, Position 2')).toBeNull());
    expect((await list()).textContent).toContain('-50');
  });
  it('goes on Escape and on a press beside it, and gives the cursor back', async () => {
    const book = engineBook();
    show(book, `/documents/${book.draft([montage])}`);
    await type('Preis, Position 1', '-50');
    await list();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('list', { name: 'Nicht gespeichert' })).toBeNull();
    expect(chip()).toHaveFocus();
    await list();
    await userEvent.click(screen.getByTestId('beleg-total'));
    expect(screen.queryByRole('list', { name: 'Nicht gespeichert' })).toBeNull();
  });
});

it('the code of another currency can be emptied and typed again', async () => {
  const book = engineBook();
  show(book, `/documents/${book.draft([montage])}`);
  await userEvent.click(await screen.findByRole('combobox', { name: 'Währung' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Andere Währung' }));
  await type('Währungscode', 'U');
  const code = screen.getByLabelText('Währungscode');
  await userEvent.clear(code);
  expect(code).toHaveFocus();
  await userEvent.type(code, 'usd');
  expect(code).toHaveValue('USD');
});

describe('the card of Fällig', () => {
  it.each(['Escape', 'press'])('goes on %s, and what was typed stays in the list', async (how) => {
    const book = engineBook();
    show(book, `/documents/${book.draft([montage])}`);
    await userEvent.click(await screen.findByRole('button', { name: /^Fällig/ }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Eigenes Datum' }), '31.02.2027');
    if (how === 'press') await userEvent.click(screen.getByTestId('beleg-total'));
    else {
      await userEvent.tab();
      act(() => screen.getByRole('button', { name: /^60 Tage/ }).focus());
      await userEvent.keyboard('{Escape}');
    }
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Eigenes Datum' })).toBeNull());
    expect((await list()).textContent).toContain('31.02.2027');
  });
});

it('a reason does not come between the press and its button', async () => {
  const book = engineBook();
  show(book, `/documents/${book.draft([montage])}`);
  const price = await screen.findByLabelText('Preis, Position 1');
  await userEvent.clear(price);
  await userEvent.type(price, '-50');
  fireEvent.pointerDown(document.body);
  act(() => price.blur());
  await act(() => new Promise((r) => setTimeout(r, 60)));
  expect(screen.queryByText('Ein Preis unter null geht nicht.')).toBeNull();
  fireEvent.pointerUp(document.body);
  await screen.findByText('Ein Preis unter null geht nicht.');
});

it('the rate of a line is the one of its day, on the row and on the codes to choose from', async () => {
  const book = engineBook();
  show(book, `/documents/${book.draft([montage, { ...montage, supplyDate: '2023-12-15' }])}`);
  await waitFor(() => expect(document.querySelector('.beleg-mk.is-rate')?.textContent).toBe('7.7 %'));
  await press('Position 2 öffnen');
  const codes = within(screen.getByRole('radiogroup', { name: 'MWST-Satz, Position 2' }));
  expect(await codes.findByRole('radio', { name: '7.7 %' })).toHaveAttribute('aria-checked', 'true');
  expect(codes.getByRole('radio', { name: '2.5 %' })).toBeInTheDocument();
});

describe('the table comes first', () => {
  // The columns of a usual draft with their gaps and padding, as measured in the browser.
  const FIGURES = 502;
  it('the column stands beside only while a description keeps its room', () => {
    expect(roomBeside(1120, FIGURES, 304)).toBe(true);
    expect(roomBeside(FIGURES + DESCRIPTION_MIN + 24 + 304, FIGURES, 304)).toBe(true);
    expect(roomBeside(FIGURES + DESCRIPTION_MIN + 24 + 303, FIGURES, 304)).toBe(false);
    expect(roomBeside(890, FIGURES, 304)).toBe(false);
    // The column gives way first: 360 with room, never under 280, and a description keeps 320 as long as that lasts.
    expect([0, FIGURES + 24 + 360 + 320, FIGURES + 24 + 300 + 320, FIGURES + 24 + 280 + 300].map((page) => sideWidth(page, FIGURES))).toEqual([360, 360, 300, 280]);
    // Not laid out yet: nothing is taken away.
    expect(roomBeside(0, FIGURES, 304)).toBe(true);
  });
  it('then the rate gives way before the description does', () => {
    expect([rowsAt(FIGURES + DESCRIPTION_MIN, FIGURES), rowsAt(FIGURES + DESCRIPTION_MIN - 1, FIGURES), rowsAt(FIGURES + 170, FIGURES), rowsAt(0, FIGURES)]).toEqual(['all', 'plain', 'stacked', 'all']);
  });
  it('without room it lies over the table when asked for, and goes on Escape, a press beside it and the button', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(890);
    const book = engineBook();
    show(book, `/documents/${book.draft([montage])}`);
    const button = await screen.findByRole('button', { name: 'Spalte daneben' });
    const over = () => document.querySelector('.beleg-sides.is-over');
    expect([button.getAttribute('aria-pressed'), document.querySelector('.beleg-sides')]).toEqual(['false', null]);
    await userEvent.click(button);
    expect(over()).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(over()).toBeNull();
    await userEvent.click(button);
    await userEvent.click(screen.getByTestId('beleg-total'));
    expect(over()).toBeNull();
    await userEvent.click(button);
    await userEvent.click(button);
    expect(over()).toBeNull();
  });
});
