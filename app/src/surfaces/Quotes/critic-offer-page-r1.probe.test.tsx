/**
 * Critic of offers on the document page, slice 1 (`docs/critics/invoice-offer-page-r1.md`): the page against the real engine
 * through `handleRest`. Open findings are `it.fails` with their number. Invented data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import DocumentsSurface from '../Documents';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { QuotesSurface } from './index';

const LINE = { description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const offer = (b: EngineBook, over: Row = {}): string => (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: [LINE], ...over }).document as Row).id as string;
const doc = (b: EngineBook, id: string) => b.read(id).document as unknown as Row & { status: string; number: string | null };

/** The page at `path`, with its own history. */
function show(b: EngineBook, path: string, history: string[] = [], call?: EngineBook['transport']) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <WorkspaceProvider initialId={b.workspaceId}>
            <PrefsProvider>
              <CapabilitiesProvider>
                <Outlet />
              </CapabilitiesProvider>
            </PrefsProvider>
          </WorkspaceProvider>
        ),
        children: [
          { path: '/documents/*', element: <DocumentsSurface /> },
          { path: '/quotes/*', element: <QuotesSurface /> },
          { path: '*', element: <p>weg</p> },
        ],
      },
    ],
    { initialEntries: [...history, path] },
  );
  const seen: string[] = [];
  router.subscribe((s) => void seen.push(s.location.pathname + s.location.search));
  const page = render(
    <TillClientProvider client={new TillClient(call ?? b.transport)}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { router, seen, page, at: () => router.state.location.pathname + router.state.location.search };
}

const wait = (ms = 150) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const sendButton = async () => {
  const b = await screen.findByRole('button', { name: 'Senden' });
  await waitFor(() => expect(b).toBeEnabled());
  return b;
};
const openPopup = async () => {
  await userEvent.click(await sendButton());
  return screen.findByRole('dialog', { name: 'Offerte senden' });
};
const mark = async (card: HTMLElement) => {
  const go = within(card).getByRole('button', { name: 'Als versendet markieren' });
  await waitFor(() => expect(go).toBeEnabled());
  return go;
};

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});



const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}offer.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
const { resolveServedActor } = nodeRequire(`${DIST}api/session.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** A book with one draft offer, and a second person of it with these rights: the page is theirs. */
function seated(capabilities: string[], value: 'page' | 'classic' = 'page') {
  const clock = { now: () => new Date().toISOString() };
  const deps: Row = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Haustechnik GmbH', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let n = 0;
  const must = (verb: string, input: Row = {}): Row => {
    const body = (handleRest(verb, { workspaceId, idempotencyKey: `t${++n}`, ...input }, deps) as { body: Row }).body;
    if (body.ok !== true) throw new Error(`${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  must('settings_set', { key: 'documents.editor_layout_default', value });
  const contactId = (must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact as Row).id as string;
  const id = (must('quotes_create', { contactId, validUntil: '2099-12-31', lines: [LINE] }).document as Row).id as string;
  const role = must('define_role', { name: 'Zweite', capabilities });
  const invited = must('invite_member', { email: 'zweite@muster.example', role: role.roleId ?? (role.role as Row).id });
  const guest = resolveServedActor(deps.store, 'zweite@muster.example') as Row;
  const joined = getAction('accept_invite').run({ ...deps, actor: guest.actor, subject: guest.subject, identitySource: guest.identitySource }, { token: invited.token }) as Row;
  if (joined.ok !== true) throw new Error(JSON.stringify(joined));
  const me = resolveServedActor(deps.store, 'zweite@muster.example') as Row;
  const asked: { verb: string; input: Row }[] = [];
  const transport: EngineBook['transport'] = async (verb, input) => {
    asked.push({ verb, input });
    return handleRest(verb, { ...input, workspaceId }, { ...deps, actor: me.actor, subject: me.subject, identitySource: me.identitySource });
  };
  return { workspaceId, id, must, asked, transport, status: () => (must('get_document', { documentId: id }).document as Row).status };
}


const focus = async () => {
  act(() => void window.dispatchEvent(new Event('focus')));
  await wait(400);
};
const quoteOf = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row };
const outbound = (b: EngineBook) => b.asked.filter((a) => /send|transition|issue_/.test(a.verb)).map((a) => a.verb);

describe('held: what is sent is what was on screen, once', () => {
  it.each(['lose', 'cut'] as const)('the answer to the sending is lost (%s): the next press is the same one', async (how) => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    const card = await openPopup();
    b.then('quotes_send', how);
    await userEvent.click(await mark(card));
    await waitFor(() => expect(card.textContent).toContain('Die Antwort ist nicht angekommen'));
    await userEvent.click(await mark(card));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Als angenommen markieren' })).toBeEnabled());
    expect(s.at()).toBe(`/quotes/${id}`);
    expect(doc(b, id)).toMatchObject({ status: 'sent', number: 'O-2026-0001' });
    const keys = b.asked.filter((a) => a.verb === 'quotes_send').map((a) => a.input.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    // The next offer gets the next number: none was used up.
    const next = offer(b);
    b.must('quotes_send', { quoteId: next });
    expect(doc(b, next).number).toBe('O-2026-0002');
  }, 30000);

  it.each<[string, Row]>([
    ['intro', { intro: 'Vom Agenten' }],
    ['valid until', { validUntil: '2098-01-01' }],
    ['price', { lines: [{ ...LINE, unitPriceMinor: 5 }] }],
    ['customer', { contactId: null }],
  ])('an agent changed the %s under the open popup: nothing goes out, and it is said', async (_, patch) => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    const card = await openPopup();
    b.must('quotes_update', { quoteId: id, patch });
    await userEvent.click(await mark(card));
    await wait(300);
    expect(doc(b, id).status).toBe('draft');
    expect(card.textContent).toMatch(/eben geändert|Kunde fehlt/);
  }, 30000);

  it('sent in a second tab: this one goes to it, with one number', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    const card = await openPopup();
    b.must('quotes_send', { quoteId: id });
    await userEvent.click(await mark(card));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Als angenommen markieren' })).toBeEnabled());
    expect(s.at()).toBe(`/quotes/${id}`);
    expect(doc(b, id).number).toBe('O-2026-0001');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('O-2026-0001');
    expect(screen.queryByRole('dialog')).toBeNull();
  }, 30000);

  it('what was typed goes first, and a double click sends once', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await sendButton();
    await userEvent.click(screen.getByRole('button', { name: 'Kopftext' }));
    await userEvent.type(await screen.findByLabelText('Schlusstext'), 'Freundliche Grüsse');
    const price = screen.getByLabelText('Preis, Position 1');
    await userEvent.clear(price);
    await userEvent.type(price, '2000');
    await userEvent.dblClick(await mark(await openPopup()));
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
    expect(doc(b, id).outro).toBe('Freundliche Grüsse');
    expect(quoteOf(b, id).figures.offeredTotalMinor).toBe(200000);
    expect(outbound(b)).toEqual(['quotes_send']);
  }, 30000);
});

describe('M1: an offer that could not be read is taken for another document', () => {
  // The reads of one short outage (a restart of TILL): the page's own, and the one of the address it is sent to.
  const afterOutage = async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, '/quotes');
    b.then('get_document', 'cut', 'cut');
    await userEvent.click(await screen.findByLabelText('Offertentwurf öffnen'));
    await wait(700);
    return { b, id, s };
  };
  it('M1: it stays an offer, and nothing but «Senden» lets it out', async () => {
    const { s } = await afterOutage();
    expect(s.at()).toMatch(/^\/quotes/);
    expect(screen.queryByRole('button', { name: 'Ausstellen' })).toBeNull();
  }, 30000);
});

describe('M2: an offer goes out while its total on screen is another one', () => {
  const total = () => document.querySelector('[data-slot=totals]')?.textContent;
  /** The price becomes 77.00 and the answer with the new figures is still out; the popup is open. */
  const typed = async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await sendButton();
    await waitFor(() => expect(total()).toContain("1'081.00"));
    const price = screen.getByLabelText('Preis, Position 1');
    b.then('document_sheet', 'hold');
    await userEvent.clear(price);
    await userEvent.type(price, '77');
    const card = await openPopup();
    await wait(200);
    return { b, id, go: within(card).getByRole('button', { name: 'Als versendet markieren' }) };
  };
  it('M2: the press waits for the figures, as on an invoice', async () => {
    const { go } = await typed();
    expect(go).toBeDisabled();
  }, 30000);
  it('M2: also when an agent changed the price meanwhile', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    const go = await mark(await openPopup());
    await wait(200);
    b.then('document_sheet', 'hold');
    b.other(id, [{ op: 'line_set', lineId: (b.read(id).lines[0] as unknown as Row).id, fields: { unitPriceMinor: 7700 } }]);
    await focus();
    expect(go).toBeDisabled();
  }, 30000);
});

describe('rights', () => {
  const READ = ['read_sales', 'read_master_data', 'read_books'];
  it('held: `send` alone sends, as the engine allows; `issue` alone does not', async () => {
    const may = seated([...READ, 'send']);
    show(may as unknown as EngineBook, `/quotes/${may.id}`);
    await userEvent.click(await mark(await openPopup()));
    await waitFor(() => expect(may.status()).toBe('sent'));
    cleanup();
    const not = seated([...READ, 'issue']);
    show(not as unknown as EngineBook, `/quotes/${not.id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Senden' }));
    await wait(300);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(not.status()).toBe('draft');
  }, 30000);
  it('L2: who may issue and not send is not told that the right to issue is missing', async () => {
    const w = seated([...READ, 'issue']);
    show(w as unknown as EngineBook, `/quotes/${w.id}`);
    await screen.findByRole('button', { name: 'Senden' });
    await wait(400);
    expect(document.body.textContent).not.toContain('Dir fehlt das Recht zum Ausstellen');
  }, 30000);
  it('L3: who may only read sees the offer behind its address with the old editor, too', async () => {
    const w = seated(READ, 'classic');
    show(w as unknown as EngineBook, `/quotes/${w.id}`);
    await wait(700);
    expect(screen.queryByRole('dialog')).not.toBeNull();
  }, 30000);
});

describe('addresses', () => {
  it('held: every state under both addresses ends in one place, and the keys of the browser lead out of it and back', async () => {
    const b = engineBook();
    const draft = offer(b);
    const [sent, accepted, old] = [offer(b), offer(b), offer(b)];
    for (const id of [sent, accepted, old]) b.must('quotes_send', { quoteId: id });
    b.must('quotes_accept', { quoteId: accepted });
    b.must('quotes_revise', { quoteId: old });
    const invoice = b.draft([LINE]);
    const ends: [string, string][] = [
      [`/documents/${draft}`, `/quotes/${draft}`],
      [`/quotes/${draft}`, `/quotes/${draft}`],
      [`/documents/${sent}`, `/quotes/${sent}`],
      [`/quotes/${sent}`, `/quotes/${sent}`],
      [`/quotes/${accepted}`, `/quotes/${accepted}`],
      [`/quotes/${old}`, `/quotes/${old}`],
      [`/quotes/${invoice}`, `/documents/${invoice}`],
      ['/quotes/doc_999', '/quotes/doc_999'],
    ];
    for (const [from, to] of ends) {
      const s = show(b, from, ['/weg']);
      await waitFor(() => expect(s.at()).toBe(to));
      await wait(400);
      expect(s.seen.length).toBeLessThan(4);
      if ([sent, accepted, old].some((id) => to.endsWith(id))) expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('O-2026-000');
      await act(async () => void (await s.router.navigate(-1)));
      expect(s.at()).toBe('/weg');
      await act(async () => void (await s.router.navigate(1)));
      await waitFor(() => expect(s.at()).toBe(to));
      cleanup();
    }
  }, 60000);
  it('held: the other editor is chosen on the page: what was typed is stored first; what is refused keeps the page', async () => {
    for (const [value, at] of [['77', '/quotes'], ['abc', null]] as const) {
      const b = engineBook();
      const id = offer(b);
      const s = show(b, `/quotes/${id}`);
      const price = await screen.findByLabelText('Preis, Position 1');
      await userEvent.clear(price);
      await userEvent.type(price, value);
      await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
      await userEvent.click(within(document.querySelector('[data-pref="documents.editor_layout"]') as HTMLElement).getByRole('radio', { name: 'Bisherig' }));
      await wait(700);
      expect(s.at()).toBe(at ?? `/quotes/${id}`);
      if (at !== null) expect(b.read(id).lines[0]?.unitPriceMinor).toBe(7700);
      else expect(screen.getByLabelText('Preis, Position 1')).toHaveValue('abc');
      cleanup();
      resetSettingsCatalogForTests();
      localStorage.clear();
    }
  }, 60000);
  it('L1: an offer begun among the documents is called sent only as far as it is', async () => {
    const b = engineBook();
    const s = show(b, '/documents/new?type=quote');
    await userEvent.type(await screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' }), 'Umsetzung{Tab}');
    await waitFor(() => expect(s.at()).toMatch(/doc_/));
    const id = s.at().split('/').pop() as string;
    b.other(id, [{ op: 'line_set', lineId: (b.read(id).lines[0] as unknown as Row).id, fields: { unitPriceMinor: 5000, taxCode: 'UST81' } }, { op: 'set', fields: { contactId: b.contactId } }]);
    await focus();
    await userEvent.click(await mark(await openPopup()));
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
    await wait(500);
    expect(document.body.textContent).toContain('als versendet markiert');
  }, 30000);
  it('L5: an address that names no offer says so', async () => {
    const b = engineBook();
    offer(b);
    show(b, '/quotes?open=doc_999');
    await wait(700);
    expect(document.body.textContent).toMatch(/nicht gefunden|existiert nicht/);
  }, 30000);
  it('L5: `?edit=` with a sent offer does not open its form', async () => {
    const b = engineBook();
    const id = offer(b);
    b.must('quotes_send', { quoteId: id });
    show(b, `/quotes?edit=${id}`);
    await wait(700);
    expect(screen.queryByRole('button', { name: 'Speichern' })).toBeNull();
  }, 30000);
  it('L5: an odd id is no blank page', async () => {
    const b = engineBook();
    show(b, '/quotes/a%2Fb');
    await wait(500);
    expect(document.body.textContent).not.toBe('');
  }, 30000);
});

describe('the draft', () => {
  it('held: option, currency without a rate, a customer made on the spot, a past day, copy', async () => {
    const b = engineBook();
    const id = offer(b, { lines: [LINE, { ...LINE, description: 'Zusatz' }] });
    const s = show(b, `/quotes/${id}`);
    await sendButton();
    await userEvent.click(screen.getByRole('button', { name: 'Position 2 öffnen' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /Option/ }));
    await waitFor(() => expect(document.querySelector('[data-slot=totals]')?.textContent).toBe("Netto1'000.00MWST 8.1 %81.00Total CHF1'081.00Optionen netto1'000.00"));
    await userEvent.click(screen.getByRole('combobox', { name: 'Währung' }));
    await userEvent.click(await screen.findByRole('option', { name: /EUR/ }));
    await waitFor(() => expect(doc(b, id).currency).toBe('EUR'));
    await userEvent.click(screen.getByRole('button', { name: /^Kunde:/ }));
    await userEvent.type(document.activeElement as HTMLElement, 'Neue Kundin');
    await userEvent.click(await screen.findByRole('option', { name: /Neue Kundin/ }));
    await waitFor(() => expect(doc(b, id).contactId).not.toBe(b.contactId));
    await userEvent.click(screen.getByRole('button', { name: /^Gültig bis/ }));
    const day = screen.getByLabelText('Eigenes Datum');
    await userEvent.clear(day);
    await userEvent.type(day, '01.02.2020{Enter}');
    await wait(400);
    expect(doc(b, id).validUntil).toBe('2099-12-31');
    await userEvent.click(within(document.querySelector('.beleg-head') as HTMLElement).getByRole('button', { name: 'Mehr' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Kopieren', 'PDF herunterladen', 'Verlauf', 'Entwurf löschen']);
    expect(s.at()).toBe(`/quotes/${id}`);
  }, 60000);
  it('L4: a position without a VAT code is refused with its reason', async () => {
    const b = engineBook();
    const id = offer(b, { lines: [{ ...LINE, taxCode: null }] });
    show(b, `/quotes/${id}`);
    const card = await openPopup();
    await userEvent.click(await mark(card));
    await wait(400);
    expect(card.textContent).toMatch(/MWST-Code/);
  }, 30000);
});

describe('the two editors', () => {
  it('the gear over the list of offers leads back to the page', async () => {
    const b = engineBook();
    b.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Verwerfen' }));
    await userEvent.click(await screen.findByRole('button', { name: /Ansicht anpassen/ }));
    await userEvent.click(within(await screen.findByRole('radiogroup', { name: 'Beleg-Editor' })).getByRole('radio', { name: 'Seite' }));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByLabelText('Offertentwurf öffnen'));
    await sendButton();
    expect(s.at()).toBe(`/quotes/${id}`);
  }, 30000);
  it('an offer opened among the documents keeps its delete in the old form', async () => {
    const b = engineBook();
    b.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    show(b, `/documents/${offer(b)}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Aktionen für Entwurf' }));
    expect(await screen.findByRole('menuitem', { name: 'Löschen' })).toBeInTheDocument();
  }, 30000);
});
