/**
 * J02 US-J02.10 on the page, «In the head» (picked 26.12.2026): what the goods of an invoice draft lack, against the real
 * engine. Invented data only.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { ALLOW_ALL, CAP, CapabilitiesContext, type Capabilities } from '../../../lib/capabilities';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook, type Row } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

/** Bottles, 24 in a crate, 40 crates on a pallet; an invoice over 960 bottles with 6 crates on it. */
function drinks(settings: Row = {}, crates = 6) {
  const book = engineBook();
  const set = (key: string, value: unknown) => book.must('settings_set', { key, value });
  set('containers.deposits', 'on');
  set('invoices.issue_without_payment_part', 'allow');
  for (const [k, v] of Object.entries(settings)) set(k, v);
  const item = (name: string, defaultUnitPriceMinor: number, code: Row = {}) => (book.must('create_item', { name, defaultUnitPriceMinor, ...code }).item as Row).id as string;
  const bottle = item('Birnensaft 3 dl', 150, { defaultTaxCode: 'UST81' });
  const crate = item('Harass 24er', 1200);
  const pallet = item('Palette Holz', 2500);
  book.must('container_set', { itemId: crate, holds: [{ itemId: bottle, qty: 24 }] });
  book.must('container_set', { itemId: pallet, holds: [{ itemId: crate, qty: 40 }] });
  const contactId = (book.must('create_contact', { name: 'Bäckerei Moser AG', partyRole: 'customer', address: { street: 'Gasse', houseNo: '1', zip: '3000', city: 'Bern', country: 'CH' } }).contact as Row).id as string;
  const lines = [{ itemId: bottle, description: 'Birnensaft 3 dl', quantityMilli: 960_000, unitPriceMinor: 150, taxCode: 'UST81' }, ...(crates === 0 ? [] : [{ itemId: crate, description: 'Harass 24er', quantityMilli: crates * 1000, unitPriceMinor: 1200, taxCode: 'none' }])];
  const id = (book.must('create_document', { type: 'invoice', contactId, lines }).document as Row).id as string;
  return { book, id, crate, pallet, set };
}
function show(book: EngineBook, id: string, rights: Capabilities = ALLOW_ALL) {
  render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <CapabilitiesContext.Provider value={rights}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/documents/${id}`]}>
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
  return userEvent.setup();
}
const chip = (name = '35 Gebinde fehlen') => screen.findByRole('button', { name });
const noChip = () => expect(screen.queryByRole('button', { name: /Gebinde fehl/ })).toBeNull();
const list = () => screen.getByRole('dialog', { name: 'Fehlende Gebinde' });
const cells = () => within(list()).getAllByRole('row').map((r) => within(r).getAllByRole('cell').map((c) => c.textContent));
const items = (book: EngineBook, id: string) => book.read(id).lines.map((l) => [l.itemId, l.quantityMilli]);

describe('containers missing on an invoice draft', () => {
  it('a chip counts them, its card lists them with their amounts, and Escape, a second press or a press outside closes it', async () => {
    const { book, id } = drinks();
    const user = show(book, id);
    await user.click(await chip());
    expect(cells()).toEqual([['34', 'Harass 24er', '408.00'], ['1', 'Palette Holz', '25.00'], ['', 'Total CHF', '433.00']]);
    expect((await chip()).getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(await chip());
    await user.click(await chip());
    await user.click(await chip());
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(await chip());
    await user.click(screen.getByRole('heading', { level: 1 }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(book.count('container_fill')).toBe(0);
  });

  it('Ergänzen puts them on the draft as lines of their own, says how many, and one press takes all of them back', async () => {
    const { book, id, crate, pallet } = drinks();
    const user = show(book, id);
    await user.click(await chip());
    await user.click(within(list()).getByRole('button', { name: 'Ergänzen' }));
    await screen.findByText('35 Gebinde ergänzt');
    expect(items(book, id).slice(1)).toEqual([[crate, 6000], [crate, 34_000], [pallet, 1000]]);
    expect(screen.queryByRole('dialog')).toBeNull();
    noChip();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await chip();
    expect(items(book, id)).toHaveLength(2);
  });

  it('the count follows a quantity; one kind is named in the message, one piece in the singular', async () => {
    const { book, id } = drinks({}, 38);
    const user = show(book, id);
    await chip('3 Gebinde fehlen');
    const bottles = async (n: string) => {
      const qty = screen.getByLabelText('Menge, Position 1');
      await user.clear(qty);
      await user.type(qty, `${n}{Tab}`);
    };
    await bottles('1080');
    await chip('8 Gebinde fehlen');
    await bottles('936');
    await user.click(await chip('1 Gebinde fehlt'));
    await user.click(within(list()).getByRole('button', { name: 'Ergänzen' }));
    await screen.findByText('1 Harass 24er ergänzt');
    noChip();
  });

  it('says nothing when the company wants nothing said, when nothing is missing, and asks nothing without deposits', async () => {
    const off = drinks({ 'containers.missing': 'off' });
    show(off.book, off.id);
    await waitFor(() => expect(off.book.count('container_missing')).toBeGreaterThan(0));
    noChip();
    cleanup();
    const without = drinks();
    without.set('containers.deposits', 'off');
    show(without.book, without.id);
    await screen.findByLabelText('Menge, Position 1');
    expect(without.book.count('container_missing')).toBe(0);
  });

  it('who may not edit sees the count and the list; the act is off and says why', async () => {
    const { book, id } = drinks();
    const user = show(book, id, { ...ALLOW_ALL, can: (c) => c !== CAP.issue });
    await user.click(await chip());
    const add = within(list()).getByRole('button', { name: 'Ergänzen' });
    expect(add.getAttribute('aria-disabled')).toBe('true');
    await user.click(add);
    expect((await screen.findAllByText('Dafür fehlt dir das Recht, Belege zu bearbeiten')).length).toBeGreaterThan(0);
    expect(book.count('container_fill')).toBe(0);
  });

  it('the window of Ausstellen says it too: added there the figures follow and the same press issues', async () => {
    const { book, id } = drinks();
    const user = show(book, id);
    await chip();
    await user.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const win = await screen.findByRole('dialog', { name: 'Rechnung ausstellen' });
    within(win).getByText('35 Gebinde fehlen');
    await user.click(within(win).getByRole('button', { name: 'Ergänzen' }));
    await waitFor(() => expect(within(win).queryByText('35 Gebinde fehlen')).toBeNull());
    await waitFor(() => expect(within(win).getAllByText(/2’061\.64|2'061\.64/).length).toBeGreaterThan(0));
    expect(within(win).queryByText(/eben geändert/)).toBeNull();
    // Taken back under the open window it is said again, and nothing asks to look at a changed draft.
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await within(win).findByText('35 Gebinde fehlen');
    expect(within(win).queryByText(/eben geändert/)).toBeNull();
    await waitFor(() => expect((within(win).getByRole('button', { name: 'Ausstellen' }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(within(win).getByRole('button', { name: 'Ausstellen' }));
    await screen.findByText(/ausgestellt, 35 Gebinde fehlen$/);
  });

  it('somebody else changed the draft meanwhile: the act in the window does not hide it, noticed before or not', async () => {
    for (const noticed of [false, true]) {
      const { book, id } = drinks();
      const user = show(book, id);
      await chip();
      await user.click(screen.getByRole('button', { name: 'Ausstellen' }));
      const win = await screen.findByRole('dialog', { name: 'Rechnung ausstellen' });
      await within(win).findByRole('table');
      book.must('document_edit', { documentId: id, ops: [{ op: 'line_add', line: { description: 'Von jemand anderem', unitPriceMinor: 10_000, taxCode: 'UST81' } }] });
      if (noticed) {
        window.dispatchEvent(new Event('focus'));
        await within(win).findByText(/eben geändert/);
      }
      await user.click(within(win).getByRole('button', { name: 'Ergänzen' }));
      await waitFor(() => expect(within(win).queryByText('35 Gebinde fehlen')).toBeNull());
      await within(win).findByText(/eben geändert/);
      expect(book.count('issue_invoice')).toBe(0);
      cleanup();
    }
  });

  it('somebody else put them on already, with something of their own: nothing is added here, and the window says it changed', async () => {
    const { book, id, crate, pallet } = drinks();
    const user = show(book, id);
    await chip();
    await user.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const win = await screen.findByRole('dialog', { name: 'Rechnung ausstellen' });
    await within(win).findByRole('table');
    const deposit = (itemId: string, n: number, unitPriceMinor: number) => ({ op: 'line_add', line: { itemId, description: 'Gebinde', quantityMilli: n * 1000, unitPriceMinor, taxCode: 'none' } });
    book.must('document_edit', { documentId: id, ops: [deposit(crate, 34, 1200), deposit(pallet, 1, 2500), { op: 'line_add', line: { description: 'Von jemand anderem', unitPriceMinor: 10_000, taxCode: 'UST81' } }] });
    await user.click(within(win).getByRole('button', { name: 'Ergänzen' }));
    await within(win).findByText(/eben geändert/);
    expect(screen.queryByText(/ergänzt$/)).toBeNull();
  });

  it('a company that issues none without them: the booking stands, Ausstellen waits for the containers', async () => {
    const { book, id } = drinks({ 'containers.missing': 'refuse' });
    const user = show(book, id);
    await chip();
    await user.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const win = await screen.findByRole('dialog', { name: 'Rechnung ausstellen' });
    await within(win).findByRole('table');
    const go = within(win).getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
    expect(go.getAttribute('aria-disabled')).toBe('true');
    await user.click(go);
    expect((await screen.findAllByText('Zuerst die Gebinde ergänzen')).length).toBeGreaterThan(0);
    expect(book.count('issue_invoice')).toBe(0);
    await user.click(within(win).getByRole('button', { name: 'Ergänzen' }));
    await waitFor(() => expect(go.getAttribute('aria-disabled')).toBeNull());
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
    await user.click(go);
    await screen.findByText(/ist ausgestellt/);
  });

  describe('«In the table», one person\'s own choice', () => {
    const inTable = () => {
      const all = drinks();
      all.book.must('prefs_set', { key: 'documents.missing_containers', value: 'table' });
      return all;
    };
    const box = () => screen.findByRole('group', { name: 'Fehlende Gebinde' });

    it('they stand pale in the table with their count and sum, and the head says nothing', async () => {
      const { book, id } = inTable();
      show(book, id);
      const rows = [...(await box()).children].map((r) => r.textContent);
      expect(rows).toEqual(['Harass 24er3412.00408.00Harass 24er ergänzen', 'Palette Holz125.0025.00Palette Holz ergänzen', '35 Gebinde fehlenErgänzen433.00']);
      noChip();
    });

    it('a plus adds only its own kind, and one press takes it back; Ergänzen adds the rest', async () => {
      const { book, id, crate, pallet } = inTable();
      const user = show(book, id);
      await user.click(within(await box()).getByRole('button', { name: 'Harass 24er ergänzen' }));
      await screen.findByText('34 Harass 24er ergänzt');
      expect(items(book, id).slice(1)).toEqual([[crate, 6000], [crate, 34_000]]);
      await within(await box()).findByText('1 Gebinde fehlt');
      await waitFor(() => expect(document.activeElement).toBe(within(screen.getByRole('group', { name: 'Fehlende Gebinde' })).getByRole('button', { name: 'Palette Holz ergänzen' })));
      await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
      await within(await box()).findByText('35 Gebinde fehlen');
      expect(items(book, id)).toHaveLength(2);
      await user.click(within(await box()).getByRole('button', { name: 'Ergänzen' }));
      await waitFor(() => expect(screen.queryByRole('group', { name: 'Fehlende Gebinde' })).toBeNull());
      expect(items(book, id).slice(1)).toEqual([[crate, 6000], [crate, 34_000], [pallet, 1000]]);
    });

    it('who may not edit has no plus, and the act is off and says why', async () => {
      const { book, id } = inTable();
      show(book, id, { ...ALLOW_ALL, can: (c) => c !== CAP.issue });
      const buttons = within(await box()).getAllByRole('button');
      expect(buttons.map((b) => [b.textContent, b.getAttribute('aria-disabled')])).toEqual([['Ergänzen', 'true']]);
    });
  });

  describe('«By itself» (containers.follow = on)', () => {
    const itself = (more: Row = {}) => drinks({ 'containers.follow': 'on', ...more }, 0);
    const mark = (name: string, n: number) => within(screen.getByRole('group', { name: new RegExp(`Position ${n}`) })).findByRole('button', { name });
    const bottles = async (user: ReturnType<typeof userEvent.setup>, n: number, of: string) => {
      const qty = screen.getByLabelText(`Menge, Position ${n}`);
      await user.clear(qty);
      await user.type(qty, `${of}{Tab}`);
    };

    it('they stand on the draft with their crate, follow the quantity, and no word is said about missing ones', async () => {
      const { book, id, crate, pallet } = itself();
      const user = show(book, id);
      await screen.findByLabelText('Menge, Position 3');
      await user.click(await mark('Folgt der Ware', 2));
      await screen.findByText('Diese Zahl folgt der Ware');
      await bottles(user, 1, '1920');
      await waitFor(() => expect(items(book, id).slice(1)).toEqual([[crate, 80_000], [pallet, 2000]]));
      await waitFor(() => expect((screen.getByLabelText('Menge, Position 2') as HTMLInputElement).value).toBe('80'));
      noChip();
      expect(book.count('container_follow')).toBe(0);
      // Two containers, one kind of goods: the rate is still said at the deposits, never at the goods.
      expect(screen.getAllByRole('button', { name: '0 %' })).toHaveLength(2);
      expect(screen.queryByRole('button', { name: /^8\.1/ })).toBeNull();
    });

    it('a number by hand keeps its pencil until it is pressed, and one press takes that back', async () => {
      const { book, id, crate, pallet } = itself();
      const user = show(book, id);
      await screen.findByLabelText('Menge, Position 3');
      await bottles(user, 2, '30');
      const pencil = await mark('Von Hand: wieder der Ware folgen', 2);
      expect(items(book, id).slice(1)).toEqual([[crate, 30_000]]);
      noChip();
      await user.click(pencil);
      await screen.findByText('Harass 24er folgt wieder der Ware');
      await mark('Folgt der Ware', 2);
      expect(items(book, id).slice(1)).toEqual([[crate, 40_000], [pallet, 1000]]);
      await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
      await mark('Von Hand: wieder der Ware folgen', 2);
      expect(items(book, id).slice(1)).toEqual([[crate, 30_000]]);
    });

    it('who may not edit is told that the number is by hand, and nothing is asked', async () => {
      const { book, id, crate } = itself();
      const line = (book.must('get_document', { documentId: id }).lines as Row[]).find((l) => l.itemId === crate) as Row;
      book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line.id, fields: { quantityMilli: 30_000 } }] });
      const user = show(book, id, { ...ALLOW_ALL, can: (c) => c !== CAP.issue });
      await screen.findByLabelText('Menge, Position 2');
      await user.click(await mark('Von Hand: wieder der Ware folgen', 2));
      await screen.findByText('Diese Zahl ist von Hand');
      expect(book.count('container_follow')).toBe(0);
    });
  });
});
