/**
 * Critic, the second slice of the invoice page, round 1, not the author's: the popup of Ausstellen with the customer read
 * again under it, and the file of a draft from «···», against the real engine. Invented data only. Every finding is repaired and held here.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { allowConsole } from '../../test-console';
import { QuotesSurface } from '../Quotes';
import DocumentsSurface from './index';
import { engineBook, type EngineBook } from './page/draftHarness';
import * as files from './page/saveFile';

type Row = Record<string, unknown>;

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const load = createRequire(`${DIST}page.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = load(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { handleRest } = load(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */
let theStore: unknown = null;
const wasHeld = SqliteStore.prototype.idempotencyScope as (this: unknown, verb: string) => string;
SqliteStore.prototype.idempotencyScope = function (this: unknown, verb: string) {
  theStore = this;
  return wasHeld.call(this, verb);
};

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const OWN = { iban: 'CH9300762011623852957', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Musterstadt', city: 'Musterstadt', country: 'CH' } };
const FULL = { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Beispielstadt', country: 'CH' };
const MAIL = 'rechnung@muster.example';
const NEW = 'neu@muster.example';
const BOTH = 'Ausstellen und senden';
const can = (without: readonly string[] = []): Capabilities => ({ whoami: null, can: (c) => !without.includes(c as string), refresh: () => undefined });

function complete(address: Row | null = FULL, vat = true) {
  const book = engineBook();
  book.must('set_creditor_profile', OWN);
  if (vat) book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
  book.must('update_contact', { contactId: book.contactId, patch: { ...(address === null ? {} : { address }), email: MAIL } });
  return book;
}
/** The book with a relay that writes down its mails, and with answers kept back one by one: `keep` names what waits, in the order asked. */
function wired(book: EngineBook) {
  const mails: string[] = [];
  const kept: { verb: string; go: () => void }[] = [];
  const keep = new Set<string>();
  let n = 0;
  const transport: Transport = async (verb, input) => {
    let answer: RestResponse;
    if (verb === 'send_invoice') {
      const deps = { store: theStore, clock: { now: () => new Date().toISOString() }, ids: { next: (p: string) => `${p}_mail${++n}` }, actor: 'user_1', emailRelay: { send: (m: { to: string }) => (mails.push(m.to), { ok: true }) } };
      answer = handleRest(verb, { ...input, workspaceId: book.workspaceId }, deps) as RestResponse;
    } else answer = await book.transport(verb, input);
    if (keep.has(verb)) await new Promise<void>((go) => kept.push({ verb, go }));
    return answer;
  };
  /** Let the answer number `i` of those kept back arrive. */
  const free = async (i = 0) => {
    kept.splice(i, 1)[0]?.go();
    await wait(80);
  };
  return { mails, transport, keep, kept, free };
}
function show(book: EngineBook, path: string, transport: Transport = book.transport, who = can()) {
  allowConsole(/not wrapped in act|Not implemented/);
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesContext.Provider value={who}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                  <Route path="/quotes/*" element={<QuotesSurface />} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const popup = () => document.querySelector<HTMLElement>('.beleg-issue');
const main = () => [...document.querySelectorAll<HTMLButtonElement>('.beleg-page button')].find((b) => /^(Ausstellen|Senden)$/.test(b.textContent ?? '')) as HTMLButtonElement;
const inPopup = (name: string) => [...(popup()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === name) as HTMLButtonElement;
const ready = async () => {
  await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull(), { timeout: 8000 });
  await wait(60);
};
const openPopup = async () => {
  await ready();
  fireEvent.click(main());
  await waitFor(() => expect(popup()).not.toBeNull());
};
const said = () => /Senden geht an (\S+)/.exec(popup()?.querySelector('.beleg-mail')?.textContent ?? '')?.[1] ?? null;
const back = () => act(() => void window.dispatchEvent(new Event('focus')));
const at = (key: string) => document.querySelector<HTMLInputElement>(`[data-field="${key}"]`);
const typed = async (key: string, text: string) => {
  await waitFor(() => expect(at(key)).not.toBeNull());
  act(() => at(key)?.focus());
  fireEvent.change(at(key) as HTMLInputElement, { target: { value: text } });
  act(() => at(key)?.blur());
};
const typeAddress = async (book: EngineBook) => {
  for (const [k, v] of [['customerStreet', 'Getippte Gasse'], ['customerZip', '3000'], ['customerCity', 'Beispielstadt'], ['customerCountry', 'CH']] as const) await typed(`press:${k}:${book.contactId}`, v);
};
const press = async (name: string) => {
  await waitFor(() => expect(inPopup(name)).toBeEnabled());
  fireEvent.click(inPopup(name));
};
const mailTo = (book: EngineBook, email: string) => book.must('update_contact', { contactId: book.contactId, patch: { email } });
const street = (book: EngineBook) => ((book.must('get_contact', { contactId: book.contactId }).contact as Row).address as Row | null)?.street;
const status = (book: EngineBook, id: string) => book.read(id).document.status;

describe('what somebody else stored meanwhile', () => {
  it('L1 back in the window and pressed at once: the address stored elsewhere is not replaced', async () => {
    const book = complete(null);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typeAddress(book);
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    w.keep.add('get_contact');
    back();
    await press('Ausstellen');
    await waitFor(() => expect(w.kept.length).toBeGreaterThan(1));
    w.keep.clear();
    while (w.kept.length > 0) await w.free();
    await wait(300);
    expect(street(book)).toBe(FULL.street);
  }, 30_000);
  for (const back_ of [false, true])
    it(`${back_ ? 'L1 ' : ''}every answer takes 150 ms, pressed 90 ms ${back_ ? 'after coming back to' : 'without leaving'} the window: not replaced`, async () => {
      const book = complete(null);
      let slow = 0;
      const id = book.draft([montage]);
      show(book, `/documents/${id}`, async (v, i) => {
        const r = await book.transport(v, i);
        if (slow > 0) await new Promise((go) => setTimeout(go, slow));
        return r;
      });
      await openPopup();
      await typeAddress(book);
      await wait(100);
      book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
      slow = 150;
      if (back_) back();
      await wait(90);
      fireEvent.click(inPopup('Ausstellen'));
      await wait(1500);
      expect([street(book), status(book, id)]).toEqual([FULL.street, 'draft']);
    }, 30_000);
  it('L1 the same with the VAT number stored first: the customer is read while it is out', async () => {
    const book = complete(null, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    await typeAddress(book);
    w.keep.add('update_company_profile');
    await press('Ausstellen');
    await waitFor(() => expect(w.kept.length).toBe(1));
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    back();
    await wait(100);
    w.keep.clear();
    await w.free();
    await wait(400);
    expect(street(book)).toBe(FULL.street);
  }, 30_000);
});

describe('an address stored elsewhere that is still not whole', () => {
  for (const back_ of [false, true])
    it(`${back_ ? 'L1 read on coming back' : 'not read'}: typed over only after a word`, async () => {
      const book = complete(null);
      const id = book.draft([montage]);
      show(book, `/documents/${id}`);
      await openPopup();
      await typeAddress(book);
      book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Neue Strasse', houseNo: '7', zip: '', city: 'Beispielstadt', country: 'CH' } } });
      if (back_) back();
      await wait(300);
      await press('Ausstellen');
      await wait(400);
      expect([street(book), status(book, id)]).toEqual(['Neue Strasse', 'draft']);
    }, 30_000);
});

describe('a press taken back, and what is typed', () => {
  it('L2 closed while the company is read for the VAT number: the number is not stored any more', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    w.keep.add('get_company_profile');
    await press('Ausstellen');
    await waitFor(() => expect(w.kept.length).toBe(1));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(popup()).toBeNull());
    w.keep.clear();
    await w.free();
    await wait(300);
    expect(status(book, id)).toBe('draft');
    expect((book.must('get_company_profile').profile as Row).mwstNo ?? null).toBeNull();
  }, 30_000);
  it('in the middle of a word when an address arrives: the word is kept among what is not stored', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    const key = `press:customerStreet:${book.contactId}`;
    await waitFor(() => expect(at(key)).not.toBeNull());
    act(() => at(key)?.focus());
    fireEvent.change(at(key) as HTMLInputElement, { target: { value: 'Halb getippt' } });
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    back();
    await wait(300);
    expect(at(key)).toBeNull();
    expect(popup()?.textContent).toContain('1 nicht gespeichert');
    expect([street(book), status(book, id)]).toEqual([FULL.street, 'draft']);
  }, 30_000);
  it('older: the name of the company changed elsewhere, its address still missing: the name is not replaced', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', { iban: OWN.iban, creditorName: 'Muster Haustechnik GmbH' });
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    show(book, `/documents/${book.draft([montage])}`);
    await openPopup();
    book.must('set_creditor_profile', { creditorName: 'Muster Gebäudetechnik GmbH' });
    for (const [k, v] of [['creditorStreet', 'Musterweg'], ['creditorBuildingNo', '1'], ['creditorZip', '8000'], ['creditorTown', 'Musterstadt']] as const) await typed(`press:${k}`, v);
    await press('Ausstellen');
    await wait(400);
    expect((book.must('get_company_profile').profile as Row).creditorName).toBe('Muster Gebäudetechnik GmbH');
  }, 30_000);
  // A browser takes the cursor from a button that is switched off; jsdom leaves it there, so the probe takes it.
  it('L5 the paper read again under the open popup: the cursor comes back to the button', async () => {
    const book = complete();
    show(book, `/documents/${book.draft([montage])}`);
    await openPopup();
    await waitFor(() => expect(inPopup('Ausstellen')).toBeEnabled());
    act(() => inPopup('Ausstellen').focus());
    book.must('update_contact', { contactId: book.contactId, patch: { address: { ...FULL, street: 'Neue Gasse' } } });
    book.then('document_sheet', 'hold');
    back();
    await waitFor(() => expect(inPopup('Ausstellen')).toBeDisabled());
    act(() => inPopup('Ausstellen').blur());
    book.release();
    await waitFor(() => expect(inPopup('Ausstellen')).toBeEnabled());
    await wait(60);
    expect(popup()?.contains(document.activeElement)).toBe(true);
  }, 30_000);
});

describe('the address the mail goes to', () => {
  it('L3 two readings under one popup, the older answer last: the newer address stays', async () => {
    const book = complete();
    const w = wired(book);
    show(book, `/documents/${book.draft([montage])}`, w.transport);
    await ready();
    w.keep.add('get_contact');
    await openPopup();
    await waitFor(() => expect(w.kept.length).toBe(1));
    mailTo(book, NEW);
    back();
    await waitFor(() => expect(w.kept.length).toBeGreaterThan(1));
    while (w.kept.length > 1) await w.free(1);
    expect(said()).toBe(NEW);
    await w.free();
    expect(said()).toBe(NEW);
  }, 30_000);
  it('L4 the answer comes while the press stores the VAT number: the mail goes to the address on screen', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    show(book, `/documents/${book.draft([montage])}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    await wait(50);
    w.keep.add('update_company_profile');
    await press(BOTH);
    await waitFor(() => expect(w.kept.length).toBe(1));
    mailTo(book, NEW);
    back();
    await wait(150);
    const onScreen = said();
    w.keep.clear();
    await w.free();
    await wait(500);
    expect(w.mails).toEqual([onScreen]);
  }, 30_000);
  it('closed and opened again: an answer of the first popup is not taken by the second', async () => {
    const book = complete();
    const w = wired(book);
    show(book, `/documents/${book.draft([montage])}`, w.transport);
    await ready();
    w.keep.add('get_contact');
    await openPopup();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(popup()).toBeNull());
    mailTo(book, NEW);
    await openPopup();
    await waitFor(() => expect(w.kept.length).toBe(2));
    await w.free(1);
    await w.free(0);
    expect(said()).toBe(NEW);
    w.keep.clear();
    await press(BOTH);
    await wait(400);
    expect(w.mails).toEqual([NEW]);
  }, 30_000);
});

describe('readings', () => {
  it('a customer that can not be read: no loop, with the popup closed and open', async () => {
    const book = complete();
    let asked = 0;
    const id = book.draft([montage]);
    const t: Transport = async (v, i) => {
      if (v === 'get_contact') asked += 1;
      return ['list_contacts', 'get_contact'].includes(v) ? ({ status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse) : book.transport(v, i);
    };
    show(book, `/documents/${id}`, t);
    await ready();
    await wait(500);
    expect(asked).toBeLessThanOrEqual(2);
    await openPopup();
    await wait(500);
    expect(asked).toBeLessThanOrEqual(4);
  }, 30_000);
  it('thirty focus events: what is typed stays, the paper is not drawn anew, the button stays on', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typeAddress(book);
    await wait(200);
    const sheets = book.count('document_sheet');
    for (let i = 0; i < 30; i += 1) back();
    await wait(300);
    expect(at(`press:customerStreet:${book.contactId}`)?.value).toBe('Getippte Gasse');
    expect(book.count('document_sheet')).toBe(sheets);
    await press('Ausstellen');
    await wait(400);
    expect([status(book, id), street(book)]).toEqual(['issued', 'Getippte Gasse']);
  }, 30_000);
  it('the postal address moved under the popup: the figures come back as they were, and it is issued on them', async () => {
    const book = complete();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await waitFor(() => expect(popup()?.textContent).toContain('324.30'));
    book.must('update_contact', { contactId: book.contactId, patch: { address: { ...FULL, street: 'Neue Gasse' } } });
    back();
    await wait(300);
    expect(popup()?.textContent).toContain('324.30');
    await press('Ausstellen');
    await wait(400);
    expect(status(book, id)).toBe('issued');
  }, 30_000);
  it('the card of an offer: address moved, focus events, marked as sent once', async () => {
    const book = complete();
    const id = book.draft([montage], { type: 'quote' });
    const w = wired(book);
    show(book, `/quotes/${id}`, w.transport);
    await openPopup();
    book.must('update_contact', { contactId: book.contactId, patch: { address: { ...FULL, street: 'Neue Gasse' }, email: NEW } });
    back();
    back();
    await wait(300);
    expect(said()).toBeNull();
    await press('Als versendet markieren');
    await wait(400);
    expect([w.mails, book.count('quotes_send'), book.count('send_invoice')]).toEqual([[], 1, 0]);
    expect(status(book, id)).not.toBe('draft');
  }, 30_000);
});

describe('the file from «···»', () => {
  const download = async () => {
    fireEvent.click([...document.querySelectorAll<HTMLButtonElement>('.beleg-head button')].find((b) => b.getAttribute('aria-label') === 'Mehr') as HTMLButtonElement);
    await wait(30);
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === 'PDF herunterladen');
    if (item !== undefined) fireEvent.click(item);
    return item !== undefined;
  };
  it('without the right to issue it is there; without the right to read the figures it is not', async () => {
    const save = vi.spyOn(files, 'saveFile').mockImplementation(() => undefined);
    const book = complete();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, book.transport, can(['issue']));
    await ready();
    expect(await download()).toBe(true);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    cleanup();
    show(book, `/documents/${id}`, async (v, i) => (v === 'document_sheet' ? ({ status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse) : book.transport(v, i)));
    await wait(600);
    expect(await download()).toBe(false);
  }, 30_000);
  for (const type of ['invoice', 'quote'] as const)
    it(`${type === 'quote' ? 'L6 ' : ''}${type} issued elsewhere between the press and the reading: no file is saved as «Entwurf»`, async () => {
      const save = vi.spyOn(files, 'saveFile').mockImplementation(() => undefined);
      const book = complete();
      const id = book.draft([montage], { type });
      show(book, type === 'quote' ? `/quotes/${id}` : `/documents/${id}`);
      await ready();
      if (type === 'invoice') book.must('issue_invoice', { invoiceId: id });
      else book.must('quotes_send', { quoteId: id });
      expect(await download()).toBe(true);
      await wait(400);
      expect(save).not.toHaveBeenCalled();
    }, 30_000);
});
