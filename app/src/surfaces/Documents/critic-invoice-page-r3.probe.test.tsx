/**
 * Independent check of the invoice page (unit 1c, critic round 3, 23.12.2026), against the real engine. Every test says
 * what the page has to do (docs/critics/invoice-page-r3.md). Since the list of open entries the chip opens that list, and
 * «Dorthin» in it leads to the field; an entry whose field went with the kind has its words there. Invented data only.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import DocumentsSurface from './index';
import { QuotesSurface } from '../Quotes';
import { engineBook, type EngineBook } from './page/draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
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
                <Route path="/quotes/*" element={<QuotesSurface />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const press = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const choose = async (box: string, option: string) => {
  await userEvent.click(await screen.findByRole('combobox', { name: box }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const ownDay = async (card: RegExp, text: string) => {
  await press(card);
  await userEvent.type(await screen.findByRole('textbox', { name: 'Eigenes Datum' }), text);
  await userEvent.tab();
  await pause(300);
};
const notStored = () => screen.queryByRole('button', { name: '1 nicht gespeichert' });
/** The page leads to an entry: what holds it has the cursor and its text. */
const ledTo = (text: string) => (document.activeElement as HTMLInputElement | null)?.value === text;

describe('H1: the first entry of a new document', () => {
  const run = async (kind: 'new' | 'draft') => {
    const book = engineBook();
    if (kind === 'new') {
      show(book, '/documents/new');
      await choose('Typ', 'Offerte');
    } else {
      show(book, `/documents/${book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], { type: 'quote' })}`);
      await screen.findByTestId('beleg-total');
    }
    await ownDay(/^Gültig bis/, '01.01.2020');
    expect(document.body.textContent).toMatch(/«Gültig bis» ist schon vorbei/);
    expect(notStored()).toBeInTheDocument();
  };
  it('a refused «Gültig bis» says why on a draft that is there', () => run('draft'));
  it('a refused «Gültig bis» says why, too, when the document begins with it', () => run('new'));
});

describe('H2: the code of another currency, emptied', () => {
  const run = async (first: string) => {
    const book = engineBook();
    show(book, `/documents/${book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }])}`);
    await screen.findByTestId('beleg-total');
    await choose('Währung', 'Andere Währung');
    const field = await screen.findByRole('textbox', { name: 'Währungscode' });
    await userEvent.type(field, first);
    await userEvent.clear(field);
    await userEvent.tab();
    await pause(300);
    if (notStored() === null) return;
    // Open: then its field is there and the page leads to it.
    await press('1 nicht gespeichert');
    await press(/^Dorthin/);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Währungscode' })).toHaveFocus());
  };
  it('is no entry any more, or its field is there', () => run('U'));
});

describe('H3: a day that is none, then another kind of document', () => {
  it('goes with its field, or stays in reach', async () => {
    show(engineBook(), '/documents/new');
    await screen.findByRole('combobox', { name: 'Typ' });
    await ownDay(/^Fällig/, '31.02.2027');
    expect(notStored()).toBeInTheDocument();
    await press(/^Fällig/);
    await choose('Typ', 'Offerte');
    await pause(300);
    if (notStored() === null) return;
    await press('1 nicht gespeichert');
    expect(screen.getByRole('list', { name: 'Nicht gespeichert' }).textContent).toContain('31.02.2027');
    await press(/^Dorthin/);
    await waitFor(() => expect(ledTo('31.02.2027')).toBe(true));
  });
});
