/**
 * Critic round 7, not the author's: the acts of an issued document at two widths, the address «Senden geht an …» names,
 * and the figures the popup of Ausstellen says, each against the real engine. Invented data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { allowConsole } from '../../test-console';
import DocumentsSurface from './index';
import { QuotesSurface } from '../Quotes';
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

/** A window of a given width that can be made wider or narrower. */
let width = 1440;
let heard = new Set<() => void>();
const setWidth = (w: number) =>
  act(() => {
    width = w;
    for (const f of [...heard]) f();
  });
beforeEach(() => {
  heard = new Set();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      if (max === null && min === null) return false;
      return (max === null || width <= Number(max[1])) && (min === null || width >= Number(min[1]));
    },
    media: query,
    addEventListener: (_: string, f: () => void) => void heard.add(f),
    removeEventListener: (_: string, f: () => void) => void heard.delete(f),
  }));
});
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
const openPopup = async () => {
  await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
  await wait(60);
  fireEvent.click(main());
  await waitFor(() => expect(popup()).not.toBeNull());
};
const said = () => /Senden geht an (\S+?)(?=[A-ZÄÖÜ]|$)/.exec([...(popup()?.querySelectorAll('.beleg-mail') ?? [])].map((x) => x.textContent).join(' '))?.[1] ?? null;
const status = (book: EngineBook, id: string) => book.read(id).document.status;

/** One document of each kind and state, made by the engine's own verbs. */
const made: Record<string, (book: EngineBook) => string> = {
  issued: (b) => {
    const id = b.draft([montage]);
    b.must('issue_invoice', { invoiceId: id });
    return id;
  },
  sent: (b) => {
    const id = made.issued!(b);
    b.must('transition_document', { documentId: id, to: 'sent' });
    return id;
  },
  part_paid: (b) => pay(b, made.issued!(b), 10000),
  paid: (b) => {
    const id = made.issued!(b);
    return pay(b, id, b.read(id).document.totalMinor as number);
  },
  cancelled: (b) => {
    const id = made.issued!(b);
    b.must('transition_document', { documentId: id, to: 'cancelled' });
    return id;
  },
  credit_note: (b) => {
    const cn = b.must('create_credit_note', { fromInvoiceId: made.issued!(b) });
    const id = ((cn.document ?? cn.creditNote) as Row).id as string;
    b.must('issue_credit_note', { creditNoteId: id });
    return id;
  },
  quote_issued: (b) => {
    const id = b.draft([montage], { type: 'quote' });
    b.must('transition_document', { documentId: id, to: 'issued' });
    return id;
  },
  quote_sent: (b) => step(b, made.quote_issued!(b), 'sent'),
  quote_accepted: (b) => step(b, made.quote_sent!(b), 'accepted'),
  quote_converted: (b) => {
    const id = made.quote_accepted!(b);
    b.must('convert_document', { documentId: id, toType: 'invoice' });
    return id;
  },
};
const step = (b: EngineBook, id: string, to: string) => (b.must('transition_document', { documentId: id, to }), id);
function pay(b: EngineBook, id: string, amountMinor: number) {
  const bank = (b.must('list_accounts').accounts as { id: string; number: string }[]).find((a) => a.number === '1020')?.id;
  b.must('record_payment', { direction: 'incoming', date: new Date().toISOString().slice(0, 10), amountMinor, bankAccountId: bank, allocations: [{ documentId: id, amountMinor }], intent: 'post_payment' });
  return id;
}

const head = () => document.querySelector<HTMLElement>('.beleg-head') as HTMLElement;
const dots = () => head().querySelector<HTMLButtonElement>('.overflow-menu-trigger[aria-label^="Weitere Aktionen"], .overflow-menu-trigger[aria-label^="Aktionen"], .beleg-more-anchor .overflow-menu-trigger');
const shown = async () => {
  await waitFor(() => expect(head()).not.toBeNull());
  await wait(60);
};
const besides = () => [...head().querySelectorAll<HTMLElement>('.btn:not(.btn--icon)')].map((b) => b.textContent ?? '');
/** Everything the head offers: what stands beside, and what the menu holds. */
const offered = async () => {
  const beside = besides();
  const d = dots();
  let menu: string[] = [];
  if (d !== null) {
    fireEvent.click(d);
    menu = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent ?? '');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  }
  return { beside, menu };
};
const take = async (name: string) => {
  const b = [...head().querySelectorAll<HTMLElement>('.btn:not(.btn--icon)')].find((x) => x.textContent === name);
  if (b !== undefined) return void fireEvent.click(b);
  fireEvent.click(dots() as HTMLButtonElement);
  fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name }));
};

const PDF = 'PDF';
const CREDIT = 'Gutschrift erstellen';
const STORNO = 'Stornieren';
const COPY = 'Kopieren';
/** What e66b509d1 offered for each state (read there with the same walk), and the right each act needs. */
const ACTS: Record<string, [string, 'issue' | 'send' | null][]> = {
  issued: [[PDF, null], [CREDIT, 'issue'], ['Senden', 'send'], [STORNO, 'issue']],
  sent: [[PDF, null], [CREDIT, 'issue'], [STORNO, 'issue']],
  part_paid: [[PDF, null], [CREDIT, 'issue'], [STORNO, 'issue']],
  paid: [[PDF, null], [CREDIT, 'issue']],
  cancelled: [[PDF, null]],
  credit_note: [['Senden', 'send'], [STORNO, 'issue']],
  // Offers have their own page since C02's second slice: the acts of this page and of the panel together, in the panel's words.
  quote_issued: [['Als versendet markieren', 'send'], [COPY, 'issue'], [STORNO, 'issue']],
  quote_sent: [['Als angenommen markieren', 'issue'], ['Als abgelehnt markieren', 'issue'], ['Als abgelaufen markieren', 'issue'], ['Revidieren', 'issue'], [COPY, 'issue'], [STORNO, 'issue']],
  quote_accepted: [['In Rechnung umwandeln', 'issue'], ['In Auftrag umwandeln', 'issue'], [COPY, 'issue']],
  quote_converted: [['Rechnung öffnen', null], [COPY, 'issue']],
};

describe('held: the same acts as before, each once, at both widths', () => {
  for (const [kind, acts] of Object.entries(ACTS))
    it(kind, async () => {
      const book = complete();
      const id = made[kind]!(book);
      for (const without of [[], ['issue'], ['send'], ['issue', 'send']])
        for (const w of [1440, 1000]) {
          width = w;
          show(book, id, rights(without));
          await shown();
          const o = await offered();
          expect([...o.beside, ...o.menu].sort(), `${w} without ${without.join()}`).toEqual(acts.filter(([, right]) => right === null || !without.includes(right)).map(([n]) => n).sort());
          if (w === 1000) expect(o.beside).not.toContain(PDF);
          cleanup();
        }
    }, 60_000);
});

describe('held: each act does its work once, beside the menu and out of it', () => {
  for (const w of [1440, 1000]) {
    it(`${w}: PDF opens, closes, opens again`, async () => {
      width = w;
      const book = complete();
      show(book, made.issued!(book));
      await shown();
      for (let i = 0; i < 2; i++) {
        await take(PDF);
        await waitFor(() => expect(screen.getAllByRole('dialog').length).toBe(1));
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      }
    }, 30_000);
    it(`${w}: Gutschrift: what is typed outlives a change of the width; one draft`, async () => {
      width = w;
      const book = complete();
      const id = made.issued!(book);
      show(book, id);
      await shown();
      await take(CREDIT);
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText(/Grund/), { target: { value: 'Falsch gemessen' } });
      setWidth(w === 1440 ? 1000 : 1440);
      await wait(20);
      setWidth(390);
      await wait(20);
      expect(within(screen.getByRole('dialog')).getByLabelText(/Grund/)).toHaveValue('Falsch gemessen');
      const go = within(screen.getByRole('dialog')).getByRole('button', { name: /erstellen/i });
      fireEvent.click(go);
      fireEvent.click(go);
      await wait(200);
      expect(book.count('create_credit_note')).toBe(1);
      expect(book.asked.find((a) => a.verb === 'create_credit_note')?.input.reason).toBe('Falsch gemessen');
    }, 30_000);
    it(`${w}: Storno asks first, then cancels once`, async () => {
      width = w;
      const book = complete();
      const id = made.issued!(book);
      show(book, id);
      await shown();
      await take(STORNO);
      expect(status(book, id)).toBe('issued');
      const ask = await waitFor(() => screen.getByRole('alertdialog'));
      fireEvent.click(within(ask).getByRole('button', { name: STORNO }));
      await wait(200);
      expect(status(book, id)).toBe('cancelled');
      expect(book.count('transition_document')).toBe(1);
    }, 30_000);
    it(`${w}: Senden sends once, to the address in its field`, async () => {
      width = w;
      const book = complete();
      const { mails, transport } = relayed(book);
      const id = made.issued!(book);
      show(book, id, rights(), transport);
      await shown();
      await take('Senden');
      const ask = await waitFor(() => screen.getByRole('alertdialog'));
      const go = within(ask).getByRole('button', { name: 'Senden' });
      fireEvent.click(go);
      fireEvent.click(go);
      await wait(200);
      expect(mails).toEqual([MAIL]);
      expect(status(book, id)).toBe('sent');
    }, 30_000);
    it(`${w}: a double press converts once`, async () => {
      width = w;
      const book = complete();
      const id = made.quote_accepted!(book);
      show(book, id);
      await shown();
      const b = [...head().querySelectorAll<HTMLElement>('.btn')].find((x) => x.textContent === 'In Rechnung umwandeln') as HTMLElement;
      fireEvent.click(b);
      fireEvent.click(b);
      await wait(200);
      expect(book.count('quotes_convert')).toBe(1);
      expect(status(book, id)).toBe('converted');
    }, 30_000);
  }
  it('the window gets wider while the menu is open: no act is there twice', async () => {
    width = 1000;
    const book = complete();
    show(book, made.issued!(book));
    await shown();
    fireEvent.click(dots() as HTMLButtonElement);
    await screen.findByRole('menu');
    setWidth(1440);
    await wait(20);
    expect(screen.getAllByText(PDF, { selector: 'button' }).length).toBe(1);
    expect(screen.getAllByText(CREDIT, { selector: 'button' }).length).toBe(1);
  }, 30_000);
});

const invoice = (book: EngineBook, extra: Row = {}) => book.draft([montage], extra);
const send = async () => {
  await waitFor(() => expect(inPopup('Ausstellen und senden')).toBeEnabled());
  fireEvent.click(inPopup('Ausstellen und senden'));
  await wait(300);
};
describe('held: «Senden geht an …»', () => {
  it('names the address the mail goes to', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    const id = invoice(book);
    show(book, id, rights(), transport);
    await openPopup();
    expect(said()).toBe(MAIL);
    await send();
    expect(mails).toEqual([MAIL]);
    expect(status(book, id)).toBe('sent');
  }, 30_000);
  it('a person who works for the customer has an address of their own: not that one', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    book.must('create_contact', { partyRole: 'customer', kind: 'person', name: 'Lea Beispiel', email: 'lea@muster.example', companyContactId: book.contactId });
    show(book, invoice(book), rights(), transport);
    await openPopup();
    expect(said()).toBe(MAIL);
    await send();
    expect(mails).toEqual([MAIL]);
  }, 30_000);
  it('an agent gives the draft another customer while the popup is open: the new address, after another press', async () => {
    const book = complete();
    const { mails, transport } = relayed(book);
    const other = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH', email: 'kasse@gastro.example', address: FULL }).contact as Row).id;
    const id = invoice(book);
    show(book, id, rights(), transport);
    await openPopup();
    book.other(id, [{ op: 'set', fields: { contactId: other } }]);
    await send();
    expect(mails).toEqual([]);
    expect(status(book, id)).toBe('draft');
    await waitFor(() => expect(said()).toBe('kasse@gastro.example'));
    await send();
    expect(mails).toEqual(['kasse@gastro.example']);
  }, 30_000);
  it('its answer without a relay: issued, nothing sent, and the page says so', async () => {
    const book = complete();
    const id = invoice(book);
    show(book, id);
    await openPopup();
    await send();
    expect(status(book, id)).toBe('issued');
    expect(document.body.textContent).toContain(`noch nicht an ${MAIL} versendet`);
  }, 30_000);
  it('nothing to say: no address, no right to send, a quote, a Gutschrift', async () => {
    const none = engineBook();
    none.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    show(none, none.draft([montage]));
    await openPopup();
    expect(popup()?.textContent).not.toContain('Senden');
    expect(inPopup('Ausstellen und senden')).toBeUndefined();
    cleanup();
    const book = complete();
    show(book, invoice(book), rights(['send']));
    await openPopup();
    expect(popup()?.textContent).not.toContain('Senden geht an');
    cleanup();
    show(book, invoice(book, { type: 'quote' }));
    await openPopup();
    expect(popup()?.textContent).not.toContain('Senden geht an');
    cleanup();
    const cn = book.must('create_credit_note', { fromInvoiceId: made.issued!(book) });
    show(book, ((cn.document ?? cn.creditNote) as Row).id as string);
    await openPopup();
    expect(popup()?.textContent).not.toContain('Senden geht an');
  }, 60_000);
});

describe('open', () => {
  for (const when of ['before the popup is opened', 'while the popup is open'])
    it(`M1 the address of the customer is corrected elsewhere ${when}: the mail goes where the popup says`, async () => {
      const book = complete();
      const { mails, transport } = relayed(book);
      const id = invoice(book);
      show(book, id, rights(), transport);
      const correct = () => book.must('update_contact', { contactId: book.contactId, patch: { email: 'neu@muster.example' } });
      if (when.startsWith('before')) {
        await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
        correct();
      }
      await openPopup();
      if (when.startsWith('while')) correct();
      // Back in this window, as after correcting it in another one.
      act(() => void window.dispatchEvent(new Event('focus')));
      await wait(200);
      const promised = said();
      await send();
      expect(mails).toEqual([promised]);
      expect(document.body.textContent).toContain(`ausgestellt und an ${mails[0]}`);
    }, 30_000);
  it('L1 who may send but not issue reads no «Senden geht an …»: neither button of this popup works', async () => {
    const book = engineBook();
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL, email: MAIL } });
    show(book, invoice(book), rights(['issue']));
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    fireEvent.click(await screen.findByText('kein Zahlteil'));
    await waitFor(() => expect(popup()).not.toBeNull());
    expect(inPopup('Ausstellen')).toBeDisabled();
    expect(popup()?.textContent).not.toContain('Senden geht an');
  }, 30_000);
});

const day = () => new Date().toISOString().slice(0, 10);
// Since the window picked on 24.12.2026 the total stands in the facts and the VAT in the booking, on the row of its account.
const words = () => popup()?.querySelector('.beleg-issue-facts')?.textContent ?? '';
const vatShown = () => [...(popup()?.querySelectorAll('.entry-preview-lines tbody tr') ?? [])].filter((r) => /MWST|Mehrwertsteuer|Umsatzsteuer/.test(r.textContent ?? '')).reduce((n, r) => n + [...r.querySelectorAll('.entry-preview-amount')].reduce((x, c) => x + (c.textContent === '' ? 0 : minor(c.textContent ?? '')), 0), 0);
const minor = (s: string) => Math.round(Number(s.replace(/[’']/g, '')) * 100);
/** The popup's two figures beside the document's own and the ledger's receivable and VAT rows. */
const compare = async (book: EngineBook, id: string, verb: string) => {
  show(book, id);
  await openPopup();
  await waitFor(() => expect(words()).toMatch(/Total[A-Z]{3} [\d.'’]+/));
  await waitFor(() => expect(popup()?.querySelector('.entry-preview-lines tfoot')).not.toBeNull());
  const text = words();
  const m = /Total([A-Z]{3}) ([\d.'’]+)/.exec(text);
  const vat = vatShown();
  fireEvent.click(inPopup('Ausstellen'));
  await waitFor(() => expect(status(book, id)).toBe('issued'));
  expect(book.count(verb)).toBe(1);
  const doc = book.read(id).document;
  const rows = book.must('get_entry', { entryId: doc.postedEntryId }).lines as { debit: number; credit: number; currency: string; taxAmount: number | null }[];
  // Every row balances: one side of the entry is the total, and the VAT is what the turnover rows carry.
  expect([rows.reduce((n, r) => n + r.debit, 0), rows.reduce((n, r) => n + r.credit, 0)]).toEqual([doc.totalMinor, doc.totalMinor]);
  expect(Math.abs(rows.reduce((n, r) => n + (r.taxAmount ?? 0), 0))).toBe(doc.taxMinor);
  expect(new Set(rows.map((r) => r.currency))).toEqual(new Set([doc.currency]));
  expect([m?.[1], minor(m?.[2] ?? ''), vat]).toEqual([doc.currency, doc.totalMinor, doc.taxMinor]);
  return { text, doc };
};
const mix = [montage, { description: 'Kaffee', quantityMilli: 1333, unitPriceMinor: 1999, taxCode: 'UST26' }, { description: 'Kupferrohr', quantityMilli: 7777, unitPriceMinor: 333, taxCode: 'UST81' }];
describe('held: the figures of the popup are the ones that get posted', () => {
  it('an invoice with two rates', async () => {
    const book = complete();
    expect((await compare(book, book.draft(mix), 'issue_invoice')).text).toMatch(/TotalCHF /);
  }, 30_000);
  it('a Gutschrift of a part of it', async () => {
    const book = complete();
    const id = book.draft(mix);
    book.must('issue_invoice', { invoiceId: id });
    const cn = book.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', amountMinor: 12345 });
    expect((await compare(book, ((cn.document ?? cn.creditNote) as Row).id as string, 'issue_credit_note')).text).toMatch(/TotalCHF /);
  }, 30_000);
  it('an invoice in EUR, and its Gutschrift', async () => {
    const book = complete();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    book.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: day(), source: 'manual', method: 'daily' });
    const id = book.draft(mix, { currency: 'EUR' });
    expect((await compare(book, id, 'issue_invoice')).text).toMatch(/TotalEUR /);
    cleanup();
    const cn = book.must('create_credit_note', { fromInvoiceId: id });
    expect((await compare(book, ((cn.document ?? cn.creditNote) as Row).id as string, 'issue_credit_note')).text).toMatch(/TotalEUR /);
  }, 60_000);
});
