/**
 * One table of everything a person can type or choose on the page, driven through every way on: the next act, closing
 * its card or line, reload, Ausstellen, the other editor, back. Nothing is lost without a word, and nothing is booked
 * that differs from the screen. Against the real engine; where it has no reason to refuse, the answer is made up.
 * Invented data only.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient, type RestResponse } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { QuotesSurface } from '../../Quotes';
import { engineBook, type EngineBook, type Row } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
/** The main act: «Senden» on an offer. */
const MAIN = /^(Ausstellen|Senden)$/;
const press = (name: string | RegExp) => userEvent.click(button(name));

/** What the page asks for and what the engine says to it: `refusing` texts and acts are answered with a refusal. */
interface Made {
  book: EngineBook;
  id: string;
  refusing: { now: ((ops: Row[]) => boolean) | null; error: string };
}

/** `plain`: without the article, whose price is one in francs and keeps the document in them. */
function start(type: 'invoice' | 'quote', plain = false): Made {
  const book = engineBook();
  book.must('settings_set', { key: 'items.units', value: 'on' });
  book.must('set_creditor_profile', { iban: 'CH4431999123000889012', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
  book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' } } });
  const itemId = book.item('Mineral', 100, { unit: 'piece' });
  book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
  const id = book.draft(
    [
      { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81', supplyDate: '2026-11-10', supplyPeriodEnd: '2026-11-20' },
      { description: 'Fahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
      ...(plain ? [] : [{ itemId, fillFromItem: true, quantityMilli: 24000 }]),
    ],
    { type },
  );
  book.must('document_edit', { documentId: id, ops: [
    { op: 'part_add', part: { kind: 'group', label: 'Material' } },
    { op: 'part_add', part: { kind: 'text', body: 'Hinweis' } },
    { op: 'part_add', part: { kind: 'subtotal', label: 'Summe' } },
  ] });
  const refusing: Made['refusing'] = { now: null, error: 'invalid_input' };
  const through = book.transport;
  book.transport = (async (verb: string, input: Row) =>
    verb === 'document_edit' && refusing.now?.(input.ops as Row[]) === true ? ({ status: 422, body: { ok: false, error: refusing.error, reason: 'das nimmt die Buchhaltung nicht' } } as unknown as RestResponse) : through(verb, input)) as EngineBook['transport'];
  return { book, id, refusing };
}

function show({ book, id }: Made) {
  return render(
    <TillClientProvider client={new TillClient(((v: string, i: Row) => book.transport(v, i)) as EngineBook['transport'])}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[`/documents/${id}`]}>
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

interface Entry {
  name: string;
  type?: 'quote';
  /** Opens what holds the field; pressed once more it closes it. */
  card?: { open: string | RegExp; close: string | RegExp };
  label: string | RegExp;
  good: string;
  /** What the engine then holds. */
  stored: (made: Made) => unknown;
  is: unknown;
  /** A text the engine refuses by itself, and why; without one the refusal is made up. */
  refused?: [string, RegExp];
  /** A text that is no value of this field. */
  none?: [string, RegExp];
  /** Not booked by the next press: a line without a price is asked for it first, another currency for its rate. */
  asks?: true;
}
const line = (n: number) => ({ book, id }: Made) => book.read(id).lines[n];
const head = (field: string) => ({ book, id }: Made) => (book.read(id).document as Row)[field];
const part = (kind: string, field: string) => ({ book, id }: Made) => book.read(id).parts.find((p) => p.kind === kind)?.[field];
const first = { open: 'Position 1 öffnen', close: 'Position 1 schliessen' };
const words = { open: /^Kopftext/, close: /^Kopftext/ };
const noDate = /«31\.02\.2026» ist kein Datum \(TT\.MM\.JJJJ\)/;

const ENTRIES: Entry[] = [
  { name: 'Beschreibung', label: 'Beschreibung, Position 1', good: 'Montage und Prüfung', stored: (m) => line(0)(m)?.description, is: 'Montage und Prüfung' },
  { name: 'Menge', label: 'Menge, Position 1', good: '4', stored: (m) => line(0)(m)?.quantityMilli, is: 4000, refused: ['-3', /Eine Menge unter null/], none: ['abc', /«abc» ist keine lesbare Zahl/] },
  { name: 'Menge, geleert', label: 'Menge, Position 1', good: '5', stored: (m) => line(0)(m)?.quantityMilli, is: 5000, none: ['', /Menge fehlt/] },
  { name: 'Preis', label: 'Preis, Position 1', good: '120.50', stored: (m) => line(0)(m)?.unitPriceMinor, is: 12050, refused: ['-50', /Ein Preis unter null/], none: ['12.-', /«12\.-» ist keine lesbare Zahl/] },
  { name: 'Leistung', card: first, label: 'Leistungsdatum, Position 1', good: '05.11.2026', stored: (m) => line(0)(m)?.supplyDate, is: '2026-11-05', refused: ['25.11.2026', /Das Ende liegt vor dem Beginn/], none: ['31.02.2026', noDate] },
  { name: 'Leistung bis', card: first, label: 'Position 1: Leistung bis', good: '25.11.2026', stored: (m) => line(0)(m)?.supplyPeriodEnd, is: '2026-11-25', refused: ['01.11.2026', /Das Ende liegt vor dem Beginn/], none: ['31.02.2026', noDate] },
  { name: 'Leistung bis, geleert', card: first, label: 'Position 1: Leistung bis', good: '', stored: (m) => line(0)(m)?.supplyPeriodEnd ?? null, is: null },
  { name: 'Text', label: 'Text', good: 'Neuer Hinweis', stored: part('text', 'body'), is: 'Neuer Hinweis' },
  { name: 'Gruppe', label: 'Gruppe', good: 'Rohre', stored: part('group', 'label'), is: 'Rohre' },
  { name: 'Zwischensumme', label: 'Zwischensumme', good: 'Bis hier', stored: part('subtotal', 'label'), is: 'Bis hier' },
  { name: 'Titel', card: words, label: 'Titel', good: 'Umbau', stored: head('title'), is: 'Umbau' },
  { name: 'Kundenreferenz', card: words, label: 'Kundenreferenz', good: 'B-17', stored: head('reference'), is: 'B-17' },
  { name: 'Einleitung', card: words, label: 'Einleitung', good: 'Guten Tag', stored: head('intro'), is: 'Guten Tag' },
  { name: 'Schlusstext', card: words, label: 'Schlusstext', good: 'Freundliche Grüsse', stored: head('outro'), is: 'Freundliche Grüsse' },
  { name: 'Notiz', card: { open: /^Notiz/, close: /^Notiz/ }, label: 'Notiz', good: 'intern', stored: head('notes'), is: 'intern' },
  { name: 'Datum', label: 'Datum', good: '01.12.2026', stored: head('supplyDate'), is: '2026-12-01', none: ['31.02.2026', noDate] },
  { name: 'Fällig', card: { open: /^Fällig/, close: /^Fällig/ }, label: 'Eigenes Datum', good: '31.01.2099', stored: head('dueDate'), is: '2099-01-31', none: ['31.02.2026', noDate] },
  { name: 'Gültig bis', type: 'quote', card: { open: /^Gültig bis/, close: /^Gültig bis/ }, label: 'Eigenes Datum', good: '31.01.2099', stored: head('validUntil'), is: '2099-01-31', refused: ['01.01.2020', /«Gültig bis» ist schon vorbei/], none: ['31.02.2026', noDate] },
  { name: 'Währungscode', label: 'Währungscode', good: 'USD', stored: head('currency'), is: 'USD', none: ['us', /«US» ist keine Währung/], asks: true },
  { name: 'letzte Zeile', label: 'Artikel, Vorlage oder freier Text', good: 'Anfahrt', stored: (m) => m.book.read(m.id).lines[3]?.description, is: 'Anfahrt', asks: true },
];

type Field = HTMLInputElement | HTMLTextAreaElement;
const at = (e: Entry) => screen.queryByRole(e.name === 'letzte Zeile' ? 'combobox' : 'textbox', { name: e.label }) as Field | null;

/** Open what holds the field and type, without leaving it. */
async function type(e: Entry, text: string): Promise<Field> {
  await screen.findByTestId('beleg-total');
  if (e.name === 'Währungscode') {
    await userEvent.click(screen.getByRole('combobox', { name: 'Währung' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Andere Währung' }));
  } else if (e.card !== undefined) await press(e.card.open);
  const field = await waitFor(() => {
    const found = at(e);
    if (found === null) throw new Error(`no field ${String(e.label)}`);
    return found;
  });
  await userEvent.clear(field);
  if (text !== '') await userEvent.type(field, text);
  return field;
}
/** The next act: the quantity of another line. */
async function nextAct(made: Made): Promise<void> {
  const other = screen.getByLabelText('Menge, Position 2');
  await userEvent.clear(other);
  await userEvent.type(other, '2');
  await userEvent.tab();
  await waitFor(() => expect(line(1)(made)?.quantityMilli).toBe(2000));
  await pause(50);
}
const asksOnReload = () => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};
async function toClassic(): Promise<void> {
  await press(/Ansicht anpassen/);
  await userEvent.click(within(await screen.findByRole('radiogroup', { name: 'Beleg-Editor' })).getByRole('radio', { name: 'Bisherig' }));
}
const popup = () => screen.queryByRole('dialog', { name: /ausstellen|senden/i });
const shows = (text: RegExp) => expect(document.body.textContent).toMatch(text);

/** Every way on with a text that cannot be stored. It stays, it says why, and nothing is issued. */
async function holds(e: Entry, made: Made, text: string, why: RegExp): Promise<void> {
  const before = e.stored(made);
  const page = show(made);
  const typed = (await type(e, text)).value;
  const stands = () => waitFor(() => expect([at(e)?.value, document.activeElement === at(e), at(e)?.getAttribute('aria-invalid')]).toEqual([typed, true, 'true']));
  await userEvent.tab();
  await waitFor(() => shows(why));
  expect(button('1 nicht gespeichert')).toBeInTheDocument();
  await nextAct(made);
  shows(why);
  if (e.card !== undefined) {
    const close = screen.queryByRole('button', { name: e.card.close, expanded: true });
    if (close !== null) await userEvent.click(close);
    expect(at(e)).toBeNull();
    shows(e.card === words || e.name === 'Notiz' ? /1 nicht gespeichert/ : why);
  }
  expect(asksOnReload()).toBe(true);
  await press('1 nicht gespeichert');
  await press(/^Dorthin/);
  await stands();
  await press(MAIN);
  await stands();
  expect(popup()).toBeNull();
  shows(why);
  await toClassic();
  await stands();
  expect(screen.queryByRole('button', { name: /^(Entwurf speichern|Speichern)$/ })).toBeNull();
  page.unmount();
  await pause(50);
  expect([made.book.read(made.id).document.status, e.stored(made)]).toEqual(['draft', before]);
}

describe.each(ENTRIES)('$name', (e) => {
  const made = () => start(e.type ?? 'invoice', e.name === 'Währungscode');

  it('a text the engine refuses stays, says why and holds the issue', async () => {
    const m = made();
    const [text, why] = e.refused ?? [e.good === '' ? '26.11.2026' : e.good, /das nimmt die Buchhaltung nicht/];
    if (e.refused === undefined) m.refusing.now = (ops) => !JSON.stringify(ops).includes('"quantityMilli":2000');
    await holds(e, m, text, why);
  });

  it.runIf(e.none !== undefined)('a text that is no value stays, says so and holds the issue', async () => {
    await holds(e, made(), ...(e.none as [string, RegExp]));
  });

  it.runIf(e.none !== undefined)('no value, not left: the first press on Ausstellen leads back to it', async () => {
    const m = made();
    show(m);
    const [text, why] = e.none as [string, RegExp];
    const typed = (await type(e, text)).value;
    await press(MAIN);
    await waitFor(() => expect([at(e)?.value, document.activeElement === at(e)]).toEqual([typed, true]));
    expect(popup()).toBeNull();
    shows(why);
  });

  it('typed and not left: a reload asks, and what is booked is what stands there', async () => {
    const m = made();
    show(m);
    await type(e, e.good);
    expect(asksOnReload()).toBe(true);
    await press(MAIN);
    await waitFor(() => expect(e.stored(m)).toEqual(e.is));
    if (e.asks) {
      await pause(200);
      // Without a rate the engine books nothing, also from a popup that was quicker than the question for the rate.
      if (e.name !== 'Währungscode') expect(popup()).toBeNull();
      else if (popup() !== null) await userEvent.click(within(popup() as HTMLElement).getByRole('button', { name: 'Ausstellen' }));
      await pause(200);
      expect(m.book.read(m.id).document.status).toBe('draft');
      return;
    }
    const card = await screen.findByRole('dialog', { name: /ausstellen|senden/i });
    const go = within(card).getByRole('button', { name: /^(Ausstellen|Als versendet markieren)$/ });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await waitFor(() => expect(m.book.read(m.id).document.status).toBe(e.type === 'quote' ? 'sent' : 'issued'));
    expect(e.stored(m)).toEqual(e.is);
  });

  it('left: stored, shown, and nothing is asked any more', async () => {
    const m = made();
    show(m);
    await type(e, e.good);
    await userEvent.tab();
    await waitFor(() => expect(e.stored(m)).toEqual(e.is));
    await nextAct(m);
    expect(asksOnReload()).toBe(false);
    expect(screen.queryByRole('button', { name: /nicht gespeichert/ })).toBeNull();
    const now = at(e);
    if (now !== null) expect(now.value).toBe(e.name === 'letzte Zeile' ? '' : e.good);
  });

  it('typed and not left: back stores it', async () => {
    const m = made();
    const page = show(m);
    await type(e, e.good);
    page.unmount();
    await waitFor(() => expect(e.stored(m)).toEqual(e.is));
  });

  it('typed and not left: the other editor opens with it', async () => {
    const m = made();
    show(m);
    await type(e, e.good);
    await toClassic();
    await screen.findByRole('button', { name: /^(Entwurf speichern|Speichern)$/ });
    expect(e.stored(m)).toEqual(e.is);
  });
});

interface Choice {
  name: string;
  type?: 'quote';
  /** Up to the place where one chooses. */
  open?: () => Promise<void>;
  choose: () => Promise<void>;
  stored: (made: Made) => unknown;
  is: unknown;
  /** What the control says it stands on. */
  shown?: () => unknown;
  /** An act on the table, not a value of a control: it is there when the engine has done it. */
  act?: true;
}
const pick = async (name: string | RegExp, option: string | RegExp) => {
  await userEvent.click(screen.getByRole('combobox', { name }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const option = () => screen.getByRole('checkbox', { name: 'Option' }) as HTMLInputElement;
const vat = () => within(screen.getByRole('radiogroup', { name: 'MWST-Satz, Position 1' })).getAllByRole('radio').map((r) => r.getAttribute('aria-checked'));
const order = ({ book, id }: Made) => book.read(id).lines.map((l) => l.description);

const CHOICES: Choice[] = [
  { name: 'MWST-Satz', open: () => press('Position 1 öffnen'), choose: () => userEvent.click(within(screen.getByRole('radiogroup', { name: 'MWST-Satz, Position 1' })).getByRole('radio', { name: '2.6 %' })), stored: (m) => line(0)(m)?.taxCode, is: 'UST26', shown: vat },
  { name: 'Einheit', choose: async () => pick('Einheit, Position 3', /Karton|Box|Schachtel|Kiste/i), stored: (m) => line(2)(m)?.unit, is: 'box', shown: () => screen.getByRole('combobox', { name: 'Einheit, Position 3' }).textContent },
  { name: 'Option', type: 'quote', open: () => press('Position 1 öffnen'), choose: () => userEvent.click(option()), stored: (m) => line(0)(m)?.optional, is: true, shown: () => option().checked },
  { name: 'Text druckt', choose: () => press('Druckt'), stored: part('text', 'hidden'), is: true, shown: () => screen.queryByRole('button', { name: 'Druckt nicht' }) === null },
  { name: 'Währung', choose: () => pick('Währung', 'EUR'), stored: head('currency'), is: 'EUR', shown: () => screen.getByRole('combobox', { name: 'Währung' }).textContent },
  { name: 'Fällig in 60 Tagen', open: () => press(/^Fällig/), choose: () => press(/^60 Tage/), stored: (m) => typeof head('dueDate')(m), is: 'string', shown: () => button(/^Fällig/).textContent },
  { name: 'Position verschieben', act: true, choose: async () => { act(() => button('Montage verschieben').focus()); await userEvent.keyboard('{ArrowDown}'); }, stored: (m) => order(m)[0], is: 'Fahrt', shown: () => (screen.getByLabelText('Beschreibung, Position 1') as HTMLTextAreaElement).value },
  { name: 'Position entfernen', act: true, choose: () => press('Position 3 entfernen'), stored: (m) => order(m).length, is: 2, shown: () => screen.queryByLabelText('Menge, Position 3') !== null },
  { name: 'Gruppe auflösen', act: true, choose: () => press('Gruppe auflösen'), stored: part('group', 'label'), is: undefined, shown: () => screen.queryByRole('textbox', { name: 'Gruppe' }) !== null },
];

describe.each(CHOICES)('the choice $name', (c) => {
  // Critic r4, J1: a choice that is not on screen cannot be taken back while it is on its way.
  it(c.act === true ? 'stands on screen once the engine has it; until then a reload asks' : 'stands on screen at once, and stays; until the engine has it a reload asks', async () => {
    const m = start(c.type ?? 'invoice', c.name === 'Währung');
    show(m);
    await screen.findByTestId('beleg-total');
    await c.open?.();
    const before = c.shown?.();
    m.book.then('document_edit', 'hold');
    await c.choose();
    await waitFor(() => expect(c.stored(m)).toEqual(c.is));
    const during = c.shown?.();
    if (c.act === true) expect(during).toEqual(before);
    else expect(during).not.toEqual(before);
    expect(asksOnReload()).toBe(true);
    act(() => m.book.release());
    await waitFor(() => expect(asksOnReload()).toBe(false));
    if (c.act === true) expect(c.shown?.()).not.toEqual(before);
    else expect(c.shown?.()).toEqual(during);
  });

  it('refused, the stored one stands there and the word stays until it is taken away', async () => {
    const m = start(c.type ?? 'invoice', c.name === 'Währung');
    show(m);
    await screen.findByTestId('beleg-total');
    await c.open?.();
    const [before, was] = [c.shown?.(), c.stored(m)];
    m.refusing.now = () => true;
    await c.choose();
    await waitFor(() => shows(/das nimmt die Buchhaltung nicht/));
    expect([c.shown?.(), c.stored(m)]).toEqual([before, was]);
    m.refusing.now = null;
    await nextAct(m);
    shows(/das nimmt die Buchhaltung nicht/);
    const close = screen.queryByRole('button', { name: 'Position 1 schliessen' });
    if (close !== null) await userEvent.click(close);
    shows(/das nimmt die Buchhaltung nicht/);
    await press('Hinweis schliessen');
    expect(document.body.textContent).not.toMatch(/das nimmt die Buchhaltung nicht/);
  });

  it('chosen again and taken, the word is gone', async () => {
    const m = start(c.type ?? 'invoice', c.name === 'Währung');
    show(m);
    await screen.findByTestId('beleg-total');
    await c.open?.();
    m.refusing.now = () => true;
    await c.choose();
    await waitFor(() => shows(/das nimmt die Buchhaltung nicht/));
    m.refusing.now = null;
    if (screen.queryByRole('button', { name: /^60 Tage/ }) === null && c.name.startsWith('Fällig')) await c.open?.();
    await c.choose();
    await waitFor(() => expect(c.stored(m)).toEqual(c.is));
    await waitFor(() => expect(document.body.textContent).not.toMatch(/das nimmt die Buchhaltung nicht/));
  });
});
