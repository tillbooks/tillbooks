/**
 * What the pick promises beside the entries (P3, P12, P13): the file of a draft, «Agent fragen», the article's text again.
 * Against the real engine; all data invented.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { KeyboardProvider, useKeyboard } from '../../../app/keyboard';
import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { ALLOW_ALL, CapabilitiesContext } from '../../../lib/capabilities';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook } from './draftHarness';
import * as files from './saveFile';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

function Palette() {
  const { paletteOpen, paletteSeed } = useKeyboard();
  return paletteOpen ? <output data-testid="palette">{paletteSeed}</output> : null;
}
async function show(book: EngineBook, id: string, shell = true) {
  const routes = (
    <Routes>
      <Route path="/documents/*" element={<DocumentsSurface />} />
    </Routes>
  );
  render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <CapabilitiesContext.Provider value={ALLOW_ALL}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/documents/${id}`]}>
                {shell ? (
                  <KeyboardProvider>
                    {routes}
                    <Palette />
                  </KeyboardProvider>
                ) : (
                  routes
                )}
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </CapabilitiesContext.Provider>
    </TillClientProvider>,
  );
  await screen.findByTestId('beleg-total');
}
const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const words = () => screen.getByRole('textbox', { name: 'Beschreibung, Position 1' });
const download = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'PDF herunterladen' }));
};

describe('the file of a draft', () => {
  it('holds what was typed a moment ago, and issues nothing', async () => {
    const save = vi.spyOn(files, 'saveFile').mockImplementation(() => undefined);
    const book = engineBook();
    const id = book.draft([montage]);
    await show(book, id);
    await userEvent.type(words(), ' Keller');
    await download();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const [base64, type, name] = save.mock.calls[0] as [string, string, string];
    expect([type, name]).toEqual(['application/pdf', 'Entwurf-Rechnung.pdf']);
    const file = atob(base64);
    expect(file.startsWith('%PDF-')).toBe(true);
    expect(file).toContain('Montage Keller');
    expect(file).toContain('Entwurf');
    expect(book.read(id).document.status).toBe('draft');
  }, 30000);

  it('is not offered for an empty document', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    book.other(id, [{ op: 'line_remove', lineId: book.read(id).lines[0]?.id }]);
    render(<div />);
    cleanup();
    await show(book, id).catch(() => undefined);
    await userEvent.click(await screen.findByRole('button', { name: 'Mehr' }));
    expect(await screen.findByRole('menuitem', { name: 'Kopieren' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'PDF herunterladen' })).toBeNull();
  }, 30000);
});

describe('Agent fragen', () => {
  it('opens the question from an open line with the line', async () => {
    const book = engineBook();
    await show(book, book.draft([montage]));
    // Round 2412-3: the head has the one agent button of every page (app/agent); the question about a line stays here.
    await userEvent.click(screen.getByRole('button', { name: 'Position 1 öffnen' }));
    const line = screen.getByRole('group', { name: /Position 1/ });
    await userEvent.click(within(line).getByRole('button', { name: 'Agent fragen' }));
    expect((await screen.findByTestId('palette')).textContent).toBe('Entwurf Rechnung, Muster AG, Position 1 «Montage»: ');
  }, 30000);

  it('is not there where nobody can be asked', async () => {
    const book = engineBook();
    await show(book, book.draft([montage]), false);
    expect(screen.queryByRole('button', { name: 'Agent fragen' })).toBeNull();
  }, 30000);
});

describe('Text aus Artikel', () => {
  it('stands where the words differ, takes the article\'s, and the undo gives the person\'s back', async () => {
    const book = engineBook();
    const itemId = book.item('Thermostatventil', 4850);
    const id = book.draft([{ itemId, description: 'Thermostatventil', quantityMilli: 1000, unitPriceMinor: 4850, taxCode: 'UST81' }]);
    const stored = () => book.read(id).lines[0]?.description;
    await show(book, id);
    expect(screen.queryByRole('button', { name: /Text aus Artikel/ })).toBeNull();
    await userEvent.type(words(), ' im Keller');
    await userEvent.click(await screen.findByRole('button', { name: 'Text aus Artikel, Position 1' }));
    await waitFor(() => expect(stored()).toBe('Thermostatventil'));
    await waitFor(() => expect(words()).toHaveValue('Thermostatventil'));
    expect(book.read(id).lines[0]?.unitPriceMinor).toBe(4850);
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(stored()).toBe('Thermostatventil im Keller'));
  }, 30000);
});
