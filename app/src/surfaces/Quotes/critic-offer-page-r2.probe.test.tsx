/**
 * Critic of offers on the document page, round 2 (`docs/critics/invoice-offer-page-r2.md`): the page against the real engine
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

const quoteOf = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row };
const outbound = (b: EngineBook) => b.asked.filter((a) => /send|transition|issue_/.test(a.verb)).map((a) => a.verb);

const READ = ['read_sales', 'read_master_data', 'read_books'];
const classic = (b: EngineBook) => b.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
/** The answers of this verb, refused as often as `n` says. */
const refusing = (b: EngineBook, verb: string, error: string, n = Infinity): EngineBook['transport'] => async (v, input) => (v === verb && n-- > 0 ? ({ status: 400, body: { ok: false, error } } as never) : b.transport(v, input));
const toEditor = async (name: 'Seite' | 'Bisherig') => {
  await userEvent.click(await screen.findByRole('button', { name: /Ansicht anpassen/ }));
  await userEvent.click(within(await screen.findByRole('radiogroup', { name: 'Beleg-Editor' })).getByRole('radio', { name }));
};
const alerts = () => screen.queryAllByRole('alert').map((x) => x.textContent).join(' ');
const PRESS = { name: 'Als versendet markieren' };

describe('M1 closed: a read that fails decides nothing', () => {
  it.each([['/quotes/', 1], ['/quotes/', 4], ['/documents/', 1], ['/documents/', 4]] as const)('%s, %i lost reads: it stays, and leads to the page of the offer', async (at, lost) => {
    const b = engineBook();
    const id = offer(b);
    b.then('get_document', ...Array<'cut'>(lost).fill('cut'));
    const s = show(b, at + id);
    for (let i = 0; i < lost; i++) {
      const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
      expect(s.at()).toBe(at + id);
      expect(screen.queryByRole('button', { name: 'Ausstellen' })).toBeNull();
      await userEvent.click(again);
      await wait(100);
    }
    await sendButton();
    expect(s.at()).toBe(`/quotes/${id}`);
    expect(screen.queryByRole('button', { name: 'Ausstellen' })).toBeNull();
  }, 30000);
  it('refused for want of the right: it says so at its address, without a loop', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`, [], refusing(b, 'get_document', 'permission_denied'));
    await wait(500);
    expect([s.at(), s.seen.length]).toEqual([`/quotes/${id}`, 0]);
    expect(document.body.textContent).toContain('Dir fehlt das nötige Recht');
  }, 30000);
});

describe('M2 closed: an offer goes out over the total on screen', () => {
  it('held while the figures are out, then over the new total', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await sendButton();
    await wait(300);
    b.then('document_sheet', 'hold');
    const price = screen.getByLabelText('Preis, Position 1');
    await userEvent.clear(price);
    await userEvent.type(price, '77');
    const card = await openPopup();
    await wait(200);
    const go = within(card).getByRole('button', PRESS);
    expect(go).toBeDisabled();
    act(() => b.release());
    await userEvent.click(await mark(card));
    expect(card.textContent).toContain('Offeriert CHF 83.24, davon MWST 6.24');
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
    expect(quoteOf(b, id).figures.offeredGrossMinor).toBe(8324);
  }, 30000);
  it.each(['transport_error', 'not_found'])('the paper fails three times (%s): the button waits, says why, and comes back by itself', async (error) => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`, [], refusing(b, 'document_sheet', error, 3));
    const card = await openPopup();
    await waitFor(() => expect(card.textContent).toContain('Die Beträge sind gerade nicht lesbar'), { timeout: 5000 });
    expect(within(card).getByRole('button', PRESS)).toBeDisabled();
    await waitFor(() => expect(within(card).getByRole('button', PRESS)).toBeEnabled(), { timeout: 15000 });
    expect(card.textContent).toContain("Offeriert CHF 1'081.00");
  }, 30000);
  it('who may not see the figures is told so, and sends', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`, [], refusing(b, 'document_sheet', 'permission_denied'));
    const card = await openPopup();
    await userEvent.click(await mark(card));
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
  }, 30000);
  it.each<[string, Row, string]>([
    ['options alone', { lines: [{ ...LINE, optional: true }] }, 'CHF 0.00'],
    ['nothing to pay', { lines: [{ ...LINE, unitPriceMinor: 0 }] }, 'CHF 0.00'],
    ['a very large one', { lines: [{ ...LINE, unitPriceMinor: 99999999999 }] }, "CHF 1'080'999'999.99"],
    ['another currency', { currency: 'EUR' }, "EUR 1'081.00"],
    ['no last day', { validUntil: null }, "CHF 1'081.00"],
    ['several pages', { lines: Array(60).fill(LINE) }, "CHF 64'860.00"],
  ])('no offer is stuck: %s', async (_, over, says) => {
    const b = engineBook();
    const id = offer(b, over);
    show(b, `/quotes/${id}`);
    const card = await openPopup();
    const go = await mark(card);
    expect(card.textContent).toContain(`Offeriert ${says}`);
    await userEvent.click(go);
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
  }, 30000);
});

describe('the address that names an offer', () => {
  /** What stands after `path`: the panel, the refusal, and how many offers the list shows. */
  const after = async (path: (id: Record<string, string>) => string, old = false, call?: (b: EngineBook) => EngineBook['transport']) => {
    const b = engineBook();
    if (old) classic(b);
    const id: Record<string, string> = { draft: offer(b), sent: offer(b), replaced: offer(b), invoice: b.draft([LINE]) };
    b.must('quotes_send', { quoteId: id.sent });
    b.must('quotes_send', { quoteId: id.replaced });
    b.must('quotes_revise', { quoteId: id.replaced });
    const s = show(b, path(id), [], call?.(b));
    await wait(900);
    return { b, id, s, panel: screen.queryByRole('dialog')?.textContent ?? '', head: document.querySelector('.beleg-head')?.textContent ?? '' };
  };
  it('opens the one it names, a replaced one too', async () => {
    const one = await after((id) => `/quotes?open=${id.sent}`);
    expect([one.head.includes('O-2026-0001'), one.s.at()]).toEqual([true, `/quotes/${one.id.sent}`]);
    cleanup();
    expect((await after((id) => `/quotes?open=${id.replaced}`)).head).toMatch(/O-2026-0002.*Ersetzt/);
    cleanup();
    // «Bisherig» keeps the panel over the list. (The settings are held per book, and every book of the harness has one id.)
    resetSettingsCatalogForTests();
    const old = await after((id) => `/quotes?open=${id.replaced}`, true);
    expect([/O-2026-0002.*Ersetzt/.test(old.panel), old.s.at(), old.s.seen.length]).toEqual([true, '/quotes', 1]);
    cleanup();
    expect((await after((id) => `/quotes?edit=${id.draft}`, true)).panel).toContain('Bearbeiten');
  }, 30000);
  it.each([['no offer', () => '/quotes?open=doc_999'], ['an invoice', (id: Record<string, string>) => `/quotes?open=${id.invoice}`]])('%s: nothing opens, it is said once, and the list is as before', async (_, path) => {
    const { b, panel, s } = await after(path);
    expect([panel, s.at(), s.seen.length]).toEqual(['', '/quotes', 1]);
    expect(alerts()).toContain('Diese Offerte wurde nicht gefunden');
    expect(document.body.textContent).not.toContain('O-2026-0002');
    expect(b.count('quotes_list')).toBe(3);
  }, 30000);
  it('a list that failed: the retry still opens it', async () => {
    await after((id) => `/quotes?open=${id.sent}`, false, (b) => refusing(b, 'quotes_list', 'transport_error', 1));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByRole('heading', { name: /O-2026-0001/ })).toBeInTheDocument();
  }, 30000);
  it('L7: the word that an offer was not found goes once another one is opened', async () => {
    await after(() => '/quotes?open=doc_999');
    await userEvent.click(screen.getByText('O-2026-0001'));
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    await wait(200);
    expect(alerts()).not.toContain('nicht gefunden');
  }, 30000);
});

describe('the two editors', () => {
  it('L8: who may send and not write finds the way back to the page, too', async () => {
    const w = seated([...READ, 'send']);
    const s = show(w as unknown as EngineBook, `/quotes/${w.id}`);
    await sendButton();
    await toEditor('Bisherig');
    await waitFor(() => expect(s.at()).toBe('/quotes'));
    await wait(300);
    expect(screen.queryByRole('button', { name: /Ansicht anpassen/ })).not.toBeNull();
  }, 30000);
  it('from the old form among the documents to the page: what was typed is stored, the offer is the same', async () => {
    const b = engineBook();
    classic(b);
    const id = offer(b);
    const s = show(b, `/documents/${id}`);
    const price = await screen.findByLabelText('Einzelpreis 1');
    await userEvent.clear(price);
    await userEvent.type(price, '77');
    await toEditor('Seite');
    await waitFor(() => expect(s.at()).toBe(`/quotes/${id}`));
    expect(b.read(id).lines[0]?.unitPriceMinor).toBe(7700);
    await sendButton();
  }, 30000);
  it('as on develop: «Ausstellen» of the old form numbers an offer that then cannot be sent by `quotes_send`', async () => {
    const b = engineBook();
    classic(b);
    const id = offer(b);
    show(b, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
    await wait(400);
    await userEvent.click(screen.getAllByRole('button', { name: 'Ausstellen' }).at(-1) as HTMLElement);
    await waitFor(() => expect(doc(b, id).status).toBe('issued'));
    expect(outbound(b)).toEqual(['transition_document']);
    expect(quoteOf(b, id).document.hasAcceptToken).toBe(false);
    expect((await b.transport('quotes_send', { quoteId: id, idempotencyKey: 'x' })).body).toMatchObject({ ok: false, error: 'illegal_transition' });
  }, 30000);
});

describe('a missing VAT code', () => {
  it.each(['quote', 'invoice'])('names the position that lacks it (%s)', async (type) => {
    const b = engineBook();
    b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = b.draft([LINE, { ...LINE, description: 'Ohne', taxCode: null }, LINE], { type });
    show(b, `/documents/${id}`);
    const main = await screen.findByRole('button', { name: /^(Senden|Ausstellen)$/ });
    await waitFor(() => expect(main).toBeEnabled());
    await userEvent.click(main);
    const card = await screen.findByRole('dialog', { name: /senden|ausstellen/i });
    const go = within(card).getByRole('button', { name: /^(Als versendet markieren|Ausstellen)$/ });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await waitFor(() => expect(card.textContent).toContain('Position 2 hat keinen MWST-Code'));
    expect(doc(b, id).status).toBe('draft');
  }, 30000);
});
