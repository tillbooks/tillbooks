/**
 * Critic round 8, not the author's: the address the popup of Ausstellen names, read again when it opens, against the real
 * engine. Invented data only.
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
import DocumentsSurface from './index';
import { engineBook, type EngineBook } from './page/draftHarness';

type Row = Record<string, unknown>;

// The harness keeps its store to itself; the relay needs it.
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
  vi.unstubAllGlobals();
});

const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const OWN = { iban: 'CH9300762011623852957', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } };
const FULL = { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' };
const MAIL = 'rechnung@muster.example';
const rights = (without: readonly string[] = []): Capabilities => ({ whoami: null, can: (c) => !without.includes(c as string), refresh: () => undefined });

function complete() {
  const book = engineBook();
  book.must('set_creditor_profile', OWN);
  book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
  book.must('update_contact', { contactId: book.contactId, patch: { address: FULL, email: MAIL } });
  return book;
}
/** The same book with a mail relay that only writes down who it was given. */
function relayed(book: EngineBook) {
  const mails: string[] = [];
  let n = 0;
  const transport: Transport = async (verb, input) => {
    if (verb !== 'send_invoice') return book.transport(verb, input);
    book.asked.push({ verb, input });
    const deps = {
      store: theStore,
      clock: { now: () => new Date().toISOString() },
      ids: { next: (p: string) => `${p}_mail${++n}` },
      actor: 'user_1',
      emailRelay: { send: (m: { to: string }) => (mails.push(m.to), { ok: true }) },
    };
    return handleRest(verb, { ...input, workspaceId: book.workspaceId }, deps) as RestResponse;
  };
  return { mails, transport };
}
function show(book: EngineBook, id: string, who = rights(), transport: Transport = book.transport) {
  allowConsole(/not wrapped in act|Not implemented/);
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesContext.Provider value={who}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/documents/${id}`]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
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
const main = () => [...document.querySelectorAll<HTMLButtonElement>('.beleg-page button')].find((b) => b.textContent === 'Ausstellen') as HTMLButtonElement;
const inPopup = (name: string) => [...(popup()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === name) as HTMLButtonElement;
const openPopup = async () => {
  await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
  await wait(60);
  fireEvent.click(main());
  await waitFor(() => expect(popup()).not.toBeNull());
};
const said = () => /Senden geht an (\S+?)(?=[A-ZÄÖÜ]|$)/.exec([...(popup()?.querySelectorAll('.beleg-mail') ?? [])].map((x) => x.textContent).join(' '))?.[1] ?? null;
const status = (book: EngineBook, id: string) => book.read(id).document.status;

const NEW = 'neu@muster.example';
const at = (key: string) => document.querySelector<HTMLInputElement>(`[data-field="${key}"]`);
const typed = async (key: string, text: string) => {
  await waitFor(() => expect(at(key)).not.toBeNull());
  act(() => at(key)?.focus());
  fireEvent.change(at(key) as HTMLInputElement, { target: { value: text } });
  act(() => at(key)?.blur());
};
const mailTo = (book: EngineBook, email: string) => book.must('update_contact', { contactId: book.contactId, patch: { email } });
const both = 'Ausstellen und senden';
const press = async (name = both) => {
  await waitFor(() => expect(inPopup(name)).toBeEnabled());
  fireEvent.click(inPopup(name));
};
const free = async (book: EngineBook) => {
  while (book.held() > 0) {
    book.release();
    await wait(30);
  }
  await wait(200);
};
const text = () => document.body.textContent ?? '';
const open = (book: EngineBook, transport?: Transport, who = rights()) => {
  const id = book.draft([montage]);
  show(book, id, who, transport);
  return id;
};
const stored = (book: EngineBook) => ((book.must('get_contact', { contactId: book.contactId }).contact as Row).address ?? {}) as Row;
/** Opened page, address corrected elsewhere, popup opened while the reading of the customer is held or lost. */
const corrected = async (how: 'hold' | 'lose' | 'cut') => {
  const book = complete();
  const { mails, transport } = relayed(book);
  const id = open(book, transport);
  await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
  await wait(60);
  mailTo(book, NEW);
  book.then('get_contact', how);
  await openPopup();
  return { book, mails, id };
};

describe('the address the popup names, read when it opens', () => {
  it('read when it opens: names and uses the corrected address, and says it after the send', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    const id = open(book, transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    mailTo(book, NEW);
    await openPopup();
    await waitFor(() => expect(said()).toBe(NEW));
    await press();
    await wait(300);
    expect(mails).toEqual([NEW]);
    expect(book.read(id).document.sentToEmail).toBe(NEW);
    expect(text()).toContain(`ausgestellt und an ${NEW} versendet`);
  }, 30_000);
  for (const how of ['hold', 'lose', 'cut'] as const)
    it(`pressed before the answer (${how})`, async () => {
      const { book, mails } = await corrected(how);
      const named = said();
      await press();
      await wait(300);
      await free(book);
      expect(text()).toContain(`ausgestellt und an ${named} versendet`);
      expect(mails).toEqual([named]);
    }, 30_000);
  it('L1 the answer arrives while the issue is out', async () => {
    const { book, mails } = await corrected('hold');
    book.then('issue_invoice', 'hold');
    await press();
    await waitFor(() => expect(book.held()).toBe(2));
    book.release();
    await wait(60);
    const now = said();
    await free(book);
    expect(mails).toEqual([now]);
  }, 30_000);
  it('L2 corrected with the popup open, back in the window', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    open(book, transport);
    await openPopup();
    mailTo(book, NEW);
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(300);
    await press();
    await wait(300);
    expect(mails).toEqual([NEW]);
  }, 30_000);
  it('the address was removed since: nothing named, no send offered', async () => {
    const book = complete();
    open(book, relayed(book).transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    mailTo(book, '');
    await openPopup();
    await waitFor(() => expect(said()).toBeNull());
    expect(inPopup(both)).toBeUndefined();
    expect(inPopup('Ausstellen')).toBeEnabled();
  }, 30_000);
  it('another customer while the first is being read: the second one is named and used', async () => {
    const book = complete();
    const other = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH', email: 'kasse@gastro.example', address: FULL }).contact as Row).id as string;
    const { mails, transport } = relayed(book);
    const id = open(book, transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    mailTo(book, NEW);
    book.must('update_contact', { contactId: other, patch: { email: 'buero@gastro.example' } });
    book.then('get_contact', 'hold');
    await openPopup();
    book.other(id, [{ op: 'set', fields: { contactId: other } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(400);
    await free(book);
    if (said() !== 'buero@gastro.example') await press();
    await waitFor(() => expect(said()).toBe('buero@gastro.example'));
    expect(status(book, id)).toBe('draft');
    await press();
    await wait(300);
    expect(mails).toEqual(['buero@gastro.example']);
  }, 30_000);
  for (const when of ['before', 'while'] as const)
    it(`merged into another customer ${when} the popup is open`, async () => {
      const book = complete();
      const other = (book.must('create_contact', { partyRole: 'customer', name: 'Muster Holding AG', email: 'kasse@holding.example', address: FULL }).contact as Row).id as string;
      const { mails, transport } = relayed(book);
      const id = open(book, transport);
      await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
      await wait(60);
      const merge = () => book.must('contacts_merge', { sourceId: book.contactId, targetId: other });
      if (when === 'before') merge();
      await openPopup();
      if (when === 'while') merge();
      await wait(200);
      if (status(book, id) === 'draft' && inPopup(both) !== undefined) await press();
      await wait(400);
      const firstMails = [...mails];
      const second = popup() === null ? null : said();
      if (popup() !== null && inPopup(both) !== undefined) await press();
      await wait(300);
      expect([firstMails, second]).toEqual([[], 'kasse@holding.example']);
      expect(mails).toEqual(['kasse@holding.example']);
    }, 30_000);
  for (const what of ['archive_contact', 'contacts_anonymise'] as const)
    for (const when of ['before', 'while'] as const)
      it(`${what} ${when} the popup is open`, async () => {
        const book = complete();
        const { mails, transport } = relayed(book);
        const id = open(book, transport);
        await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
        await wait(60);
        let got = 'ok';
        const go = () => {
          try {
            book.must(what, { contactId: book.contactId });
          } catch (e) {
            got = String(e).slice(0, 200);
          }
        };
        if (when === 'before') go();
        await openPopup();
        if (when === 'while') go();
        await wait(200);
        const named = said();
        if (inPopup(both) !== undefined) await press();
        await wait(400);
        // An erasure is refused while a draft stands; an archived customer keeps the address the draft was made for.
        expect(got.startsWith('Error')).toBe(what === 'contacts_anonymise');
        expect([named, mails, book.read(id).document.sentToEmail]).toEqual([MAIL, [MAIL], MAIL]);
      }, 30_000);
  it('no right to read contacts at all: nothing named; the reading refused: the known address, named and used', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    const no = (verbs: string[]): Transport => async (v, i) => (verbs.includes(v) ? ({ status: 403, body: { ok: false, error: 'permission_denied' } } as RestResponse) : transport(v, i));
    open(book, no(['list_contacts', 'get_contact']));
    await openPopup();
    await wait(100);
    expect(said()).toBeNull();
    expect(inPopup(both)).toBeUndefined();
    cleanup();
    open(book, no(['get_contact']));
    await openPopup();
    await wait(100);
    expect(said()).toBe(MAIL);
    await press();
    await wait(300);
    expect(mails).toEqual([MAIL]);
  }, 30_000);
  /** A customer without a postal address; everything else there. */
  const bare = () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    mailTo(book, MAIL);
    return book;
  };
  const fields = async (book: EngineBook) => {
    for (const [k, v] of [['customerStreet', 'Getippte Gasse'], ['customerZip', '3000'], ['customerCity', 'Bern'], ['customerCountry', 'CH']] as const) await typed(`press:${k}:${book.contactId}`, v);
  };
  it('typed while the customer is read; the answer brings an address stored since', async () => {
    const book = bare();
    const id = open(book, relayed(book).transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    book.then('get_contact', 'hold');
    await openPopup();
    await fields(book);
    await free(book);
    const pop = popup()?.textContent;
    const still = at(`press:customerStreet:${book.contactId}`)?.value;
    const off = inPopup('Ausstellen')?.disabled;
    if (off === false) await press('Ausstellen');
    await wait(300);
    expect([still, off, status(book, id)]).toEqual([undefined, true, 'draft']);
    expect(pop).toContain('3 nicht gespeichert');
    expect(stored(book).street).toBe(FULL.street);
  }, 30_000);
  it('read before the press stores, answered after: what was stored is not asked for again and is issued', async () => {
    const book = bare();
    const id = open(book, relayed(book).transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    book.then('get_contact', 'hold');
    await openPopup();
    await fields(book);
    book.then('update_contact', 'hold');
    await press('Ausstellen');
    await waitFor(() => expect(book.held()).toBe(2));
    // The write answers first, the older reading after it.
    book.then('document_sheet', 'hold');
    book.then('issue_invoice', 'hold');
    book.release();
    await wait(60);
    await free(book);
    expect(status(book, id)).toBe('issued');
    expect(stored(book).street).toBe('Getippte Gasse');
  }, 30_000);
  it('L4 the write answers, then the older reading, before anything is issued', async () => {
    const book = bare();
    const id = open(book);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    const answers: (() => void)[] = [];
    cleanup();
    let first = true;
    const t: Transport = async (v, i) => {
      const r = await book.transport(v, i);
      if (v === 'get_contact' && first) {
        first = false;
        await new Promise<void>((go) => answers.push(go));
      }
      return r;
    };
    show(book, id, rights(), t);
    await openPopup();
    await fields(book);
    book.then('issue_invoice', 'cut');
    await press('Ausstellen');
    await wait(300);
    const before = popup()?.textContent;
    answers.forEach((go) => go());
    await wait(300);
    const after = popup()?.textContent;
    const off = inPopup('Ausstellen').disabled;
    if (!off) await press('Ausstellen');
    await wait(400);
    expect(before).not.toContain('Adresse von');
    expect(after).not.toContain('Adresse von');
    expect(status(book, id)).toBe('issued');
  }, 30_000);
  it('the address was made unusable since: the popup lists it on opening', async () => {
    const book = complete();
    open(book, relayed(book).transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    book.must('update_contact', { contactId: book.contactId, patch: { address: { street: '', houseNo: '', zip: '', city: '', country: 'CH' } } });
    await openPopup();
    await wait(200);
    expect(inPopup('Ausstellen')).toBeEnabled();
    expect(at(`press:customerStreet:${book.contactId}`)).not.toBeNull();
  }, 30_000);
  it('L3 an address stored since: neither asked for nor said to be missing', async () => {
    const book = bare();
    open(book, relayed(book).transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    await openPopup();
    await wait(400);
    const pop = popup()?.textContent;
    await press('Ausstellen');
    await wait(300);
    expect(at(`press:customerStreet:${book.contactId}`)).toBeNull();
    expect(pop).not.toContain('fehlt die Adresse');
  }, 30_000);
  it('older: a customer made after the page was opened is named', async () => {
    const book = complete();
    const { transport } = relayed(book);
    const id = open(book, transport);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    await wait(60);
    const other = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH', email: 'kasse@gastro.example', address: FULL }).contact as Row).id;
    book.other(id, [{ op: 'set', fields: { contactId: other } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(300);
    await openPopup();
    await wait(200);
    expect(said()).toBe('kasse@gastro.example');
  }, 30_000);
});
