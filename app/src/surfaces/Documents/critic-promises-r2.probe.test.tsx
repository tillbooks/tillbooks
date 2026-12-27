/**
 * Critic, the second slice of the invoice page, round 2, not the author's: the repairs of round 1 in other orders of answers,
 * against the real engine. Invented data only. Every finding is repaired and held here.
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


const profile = (book: EngineBook) => book.must('get_company_profile').profile as Row;
const HALF = { street: 'Neue Strasse', houseNo: '7', zip: '', city: 'Beispielstadt', country: 'CH' };
const store = (book: EngineBook, address: Row) => book.must('update_contact', { contactId: book.contactId, patch: { address } });
const escape = async () => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(popup()).toBeNull());
};
const words = () => popup()?.textContent ?? '';

describe('typed over', () => {
  it('L1 first press refused for something else, address read before: the second does not replace it without a word', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typeAddress(book);
    store(book, HALF);
    back();
    await wait(300);
    book.then('get_contact', 'cut');
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id)]).toEqual(['Neue Strasse', 'draft']);
    expect(words()).not.toContain('Adresse wurde inzwischen');
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id)]).toEqual(['Neue Strasse', 'draft']);
  }, 30_000);
  it('the same, the company refused first (another account there by now)', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', { creditorName: OWN.creditorName, address: OWN.address });
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed('press:iban', OWN.iban);
    await typeAddress(book);
    store(book, HALF);
    back();
    await wait(300);
    book.must('set_creditor_profile', { iban: 'CH5604835012345678009' });
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id)]).toEqual(['Neue Strasse', 'draft']);
    // The account typed here is still an entry: it is let go first.
    expect(inPopup('Ausstellen')).toBeDisabled();
  }, 30_000);
  it('refused with the word, pressed again: goes through, and a third address after it is asked about anew', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typeAddress(book);
    store(book, HALF);
    await press('Ausstellen');
    await wait(300);
    expect(words()).toContain('Adresse wurde inzwischen');
    store(book, { ...HALF, street: 'Dritte Strasse' });
    back();
    await wait(200);
    await press('Ausstellen');
    await wait(300);
    expect([street(book), status(book, id)]).toEqual(['Dritte Strasse', 'draft']);
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id)]).toEqual(['Getippte Gasse', 'issued']);
  }, 30_000);
  it('typed, emptied, another one read, typed again over that one: no word needed, goes through', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    const key = `press:customerStreet:${book.contactId}`;
    await typed(key, 'Getippte Gasse');
    await typed(key, '');
    store(book, HALF);
    back();
    await wait(300);
    expect(at(key)?.value).toBe('Neue Strasse');
    await typed(`press:customerZip:${book.contactId}`, '3000');
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id)]).toEqual(['Neue Strasse', 'issued']);
  }, 30_000);
  it('whitespace only, then another one read and completed: not replaced by blanks', async () => {
    const book = complete(null);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed(`press:customerStreet:${book.contactId}`, '   ');
    store(book, HALF);
    back();
    await wait(300);
    await typed(`press:customerZip:${book.contactId}`, '3000');
    await press('Ausstellen');
    await wait(400);
    expect(street(book)).toBe('Neue Strasse');
  }, 30_000);
  it('L4 two customers: typed for the first, the draft goes to a second with half an address, completed there: no false word', async () => {
    const book = complete(null);
    const second = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel AG', address: HALF }).contact as Row).id as string;
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed(`press:customerStreet:${book.contactId}`, 'Getippte Gasse');
    book.other(id, [{ op: 'set', fields: { contactId: second } }]);
    back();
    await waitFor(() => expect(at(`press:customerZip:${second}`)).not.toBeNull(), { timeout: 5000 });
    await typed(`press:customerZip:${second}`, '3000');
    // The words for the first customer are let go in the list.
    fireEvent.click([...document.querySelectorAll('button')].find((b) => /nicht gespeichert/.test(b.textContent ?? '') && !popup()?.contains(b)) as HTMLElement);
    await wait(50);
    const drop = [...document.querySelectorAll<HTMLElement>(`[data-entry="press:customerStreet:${book.contactId}"] button`)].at(-1);
    expect(drop).toBeDefined();
    fireEvent.click(drop as HTMLElement);
    await wait(50);
    if (popup() === null) await openPopup();
    await press('Ausstellen');
    await wait(400);
    expect(status(book, id)).toBe('issued');
  }, 30_000);
  it('the company stored, the customer refused: the next press stores the rest, and the company once', async () => {
    const book = engineBook();
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    book.must('set_creditor_profile', { creditorName: OWN.creditorName, address: OWN.address });
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed('press:iban', OWN.iban);
    await typeAddress(book);
    store(book, HALF);
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id), profile(book).creditorIban]).toEqual(['Neue Strasse', 'draft', OWN.iban]);
    await press('Ausstellen');
    await wait(400);
    expect([street(book), status(book, id), book.count('set_creditor_profile')]).toEqual(['Getippte Gasse', 'issued', 1]);
  }, 30_000);
});

describe('a reading not taken because a press is out', () => {
  it('the mail corrected, the press refused: the popup names the new one afterwards', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    await wait(50);
    // Both corrected in another window: the mail of the customer, and the company's own number.
    mailTo(book, NEW);
    book.must('update_company_profile', { mwstNo: 'CHE-222.222.225 MWST' });
    w.keep.add('get_contact');
    back();
    await press(BOTH);
    await waitFor(() => expect(w.kept.length).toBeGreaterThan(0));
    w.keep.clear();
    while (w.kept.length > 0) await w.free();
    await wait(400);
    expect(status(book, id)).toBe('draft');
    expect(said()).toBe(NEW);
  }, 30_000);
  it('L2 the same, answered while the company is read', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    await wait(50);
    mailTo(book, NEW);
    book.must('update_company_profile', { mwstNo: 'CHE-222.222.225 MWST' });
    w.keep.add('get_company_profile');
    await press(BOTH);
    await waitFor(() => expect(w.kept.length).toBe(1));
    back();
    await wait(150);
    w.keep.clear();
    await w.free();
    await wait(600);
    expect(status(book, id)).toBe('draft');
    expect(words()).toContain('222.222.225');
    expect(said()).toBe(NEW);
  }, 30_000);
  it('L2 nothing typed, pressed before the first reading answered, the issue lost on the way: the popup names the address stored now', async () => {
    const book = complete();
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await ready();
    mailTo(book, NEW);
    w.keep.add('get_contact');
    w.keep.add('issue_invoice');
    book.then('issue_invoice', 'cut');
    await openPopup();
    await press(BOTH);
    await waitFor(() => expect(w.kept.map((k) => k.verb)).toEqual(['get_contact', 'issue_invoice']));
    w.keep.clear();
    await w.free(0);
    await w.free(0);
    await wait(400);
    expect(status(book, id)).toBe('draft');
    expect(said()).toBe(NEW);
  }, 30_000);
  it('L2 closed under a press and opened again before its answer: the popup names the address stored now', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    await wait(50);
    w.keep.add('update_company_profile');
    await press(BOTH);
    await waitFor(() => expect(w.kept.length).toBe(1));
    await escape();
    mailTo(book, NEW);
    await openPopup();
    await wait(200);
    w.keep.clear();
    await w.free();
    await wait(500);
    expect(status(book, id)).toBe('draft');
    const named = said();
    await press(BOTH);
    await wait(500);
    expect(named).toBe(NEW);
  }, 30_000);
  it('L3 the number stored by a press taken back: the paper is read again and does not go on asking for it', async () => {
    const book = complete(FULL, false);
    const w = wired(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, w.transport);
    await openPopup();
    await typed('press:vatNumber', 'CHE-111.111.118');
    w.keep.add('update_company_profile');
    await press('Ausstellen');
    await waitFor(() => expect(w.kept.length).toBe(1));
    await escape();
    w.keep.clear();
    await w.free();
    await wait(300);
    expect(profile(book).mwstNo).toContain('111.111.118');
    await openPopup();
    await wait(300);
    expect(words()).not.toContain('fehlt deine MWST-Nummer');
  }, 30_000);
});

describe('the name of the company', () => {
  const creditor = async () => {
    for (const [k, v] of [['creditorStreet', 'Musterweg'], ['creditorBuildingNo', '1'], ['creditorZip', '8000'], ['creditorTown', 'Musterstadt']] as const) await typed(`press:${k}`, v);
  };
  const bare = (name: string | null) => {
    const book = engineBook();
    book.must('set_creditor_profile', { iban: OWN.iban, ...(name === null ? {} : { creditorName: name }) });
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    store(book, FULL);
    return book;
  };
  it('changed here and elsewhere: a word first, then the one typed here', async () => {
    const book = bare('Muster Haustechnik GmbH');
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed('press:creditorName', 'Hier Getippt GmbH');
    await creditor();
    book.must('set_creditor_profile', { creditorName: 'Dort Geändert GmbH' });
    await press('Ausstellen');
    await wait(400);
    expect([profile(book).creditorName, status(book, id)]).toEqual(['Dort Geändert GmbH', 'draft']);
    await press('Ausstellen');
    await wait(400);
    expect([profile(book).creditorName, status(book, id)]).toEqual(['Hier Getippt GmbH', 'issued']);
  }, 30_000);
  it('the first name ever: stored as offered; one given elsewhere meanwhile stays', async () => {
    for (const there of [null, 'Dort Geändert GmbH']) {
      const book = bare(null);
      const id = book.draft([montage]);
      show(book, `/documents/${id}`);
      await openPopup();
      const offered = at('press:creditorName')?.value;
      await creditor();
      if (there !== null) book.must('set_creditor_profile', { creditorName: there });
      await press('Ausstellen');
      await wait(400);
      expect([profile(book).creditorName, status(book, id)]).toEqual([there ?? offered, 'issued']);
      cleanup();
    }
  }, 30_000);
  it('only the account is stored: the name there is not touched, none is sent', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', { creditorName: OWN.creditorName, address: OWN.address });
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    store(book, FULL);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await openPopup();
    await typed('press:iban', OWN.iban);
    book.must('set_creditor_profile', { creditorName: 'Dort Geändert GmbH' });
    await press('Ausstellen');
    await wait(400);
    expect([profile(book).creditorName, status(book, id)]).toEqual(['Dort Geändert GmbH', 'issued']);
    expect(book.asked.filter((a) => a.verb === 'set_creditor_profile').map((a) => 'creditorName' in a.input)).toEqual([false]);
  }, 30_000);
});

describe('the cursor', () => {
  const redrawn = async (put: () => void) => {
    const book = complete(FULL, false);
    show(book, `/documents/${book.draft([montage])}`);
    await openPopup();
    await waitFor(() => expect(inPopup('Ausstellen')).toBeEnabled());
    act(() => inPopup('Ausstellen').focus());
    store(book, { ...FULL, street: 'Neue Gasse' });
    book.then('document_sheet', 'hold');
    back();
    await waitFor(() => expect(inPopup('Ausstellen')).toBeDisabled());
    act(() => inPopup('Ausstellen').blur());
    act(put);
    const chosen = document.activeElement;
    book.release();
    await wait(300);
    return { chosen, now: document.activeElement, book };
  };
  it('put into a field of the popup, or on the page, while the paper is read: it stays there', async () => {
    const a = await redrawn(() => at('press:vatNumber')?.focus());
    expect(a.chosen).toBe(at('press:vatNumber'));
    expect(a.now).toBe(a.chosen);
    cleanup();
    const b = await redrawn(() => document.querySelector<HTMLElement>('[data-field="last"]')?.focus());
    expect(b.chosen).not.toBe(document.body);
    expect(b.now).toBe(b.chosen);
  }, 30_000);
  it('the popup closed while the paper is read: the cursor is not taken back into it, nor when it is opened again', async () => {
    const r = await redrawn(() => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(popup()?.contains(r.now) ?? false).toBe(false);
  }, 30_000);
});

describe('the file, sent elsewhere a moment before', () => {
  const download = async () => {
    fireEvent.click([...document.querySelectorAll<HTMLButtonElement>('.beleg-head button')].find((b) => b.getAttribute('aria-label') === 'Mehr') as HTMLButtonElement);
    await wait(30);
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === 'PDF herunterladen');
    if (item !== undefined) fireEvent.click(item);
    return item !== undefined;
  };
  const make = (book: EngineBook, type: string): string => {
    if (type !== 'credit_note') return book.draft([montage], { type });
    const from = book.draft([montage]);
    book.must('issue_invoice', { invoiceId: from });
    const c = book.must('create_credit_note', { fromInvoiceId: from });
    return ((c.document ?? c.creditNote) as Row).id as string;
  };
  for (const type of ['invoice', 'order', 'credit_note', 'quote'])
    for (const how of ['draft', 'sent', 'deleted'])
      it(`${type}, ${how}`, async () => {
        const save = vi.spyOn(files, 'saveFile').mockImplementation(() => undefined);
        const book = complete();
        const id = make(book, type);
        show(book, type === 'quote' ? `/quotes/${id}` : `/documents/${id}`);
        await ready();
        if (how === 'deleted') book.must('transition_document', { documentId: id, to: 'cancelled' });
        else if (how === 'sent') {
          if (type === 'invoice') book.must('issue_invoice', { invoiceId: id });
          else if (type === 'credit_note') book.must('issue_credit_note', { creditNoteId: id });
          else if (type === 'quote') book.must('quotes_send', { quoteId: id });
          else book.must('transition_document', { documentId: id, to: 'issued' });
        }
        expect(await download()).toBe(true);
        await wait(500);
        expect(save.mock.calls.length).toBe(how === 'draft' ? 1 : 0);
        // Sent: the page is the one of the issued paper by now.
        if (how === 'sent') expect([...document.querySelectorAll('.beleg-page button')].map((b) => b.textContent)).not.toContain('Ausstellen');
      }, 30_000);
});
