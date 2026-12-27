/**
 * Critic of offers on the document page, round 3 (`docs/critics/invoice-offer-page-r3.md`): the page against the real engine
 * through `handleRest`. Open findings are `it.fails` with their number. Invented data only.
 */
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

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const quoteOf = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row };

const O = { ...LINE, optional: true };
const refusing = (b: EngineBook, verb: string, error: string): EngineBook['transport'] => async (v, input) => (v === verb ? ({ status: 400, body: { ok: false, error } } as never) : b.transport(v, input));
/** The card of «Senden» over an offer of these lines. */
const cardOf = async (over: Row, refuse?: string) => {
  const b = engineBook();
  const id = offer(b, over);
  show(b, `/quotes/${id}`, [], refuse === undefined ? undefined : refusing(b, 'document_sheet', refuse));
  const card = await openPopup();
  await wait(700);
  return { b, id, card, go: within(card).getByRole('button', { name: 'Als versendet markieren' }) };
};

describe('the card of «Senden» says what the engine then holds', () => {
  it.each<[string, Row, string, string | null]>([
    ['one option', { lines: [LINE, O] }, "CHF 1'081.00, davon MWST 81.00", "Optionen CHF 1'000.00, ohne MWST"],
    ['several, two rates', { lines: [LINE, O, { ...O, unitPriceMinor: 25050 }, { ...O, taxCode: 'UST26', unitPriceMinor: 1000 }] }, "CHF 1'081.00, davon MWST 81.00", "Optionen CHF 1'260.50, ohne MWST"],
    ['options alone', { lines: [O] }, 'CHF 0.00, davon MWST 0.00', "Optionen CHF 1'000.00, ohne MWST"],
    ['euro', { currency: 'EUR', lines: [LINE, O] }, "EUR 1'081.00, davon MWST 81.00", "Optionen EUR 1'000.00, ohne MWST"],
    ['none', {}, "CHF 1'081.00, davon MWST 81.00", null],
  ])('%s', async (_, over, total, options) => {
    const { b, id, card, go } = await cardOf(over);
    expect(card.textContent).toMatch(/^Du verschickst die Offerte selbst/);
    expect(card.textContent).toContain(`Offeriert ${total}`);
    if (options === null) expect(card.textContent).not.toContain('Option');
    else expect(card.textContent).toContain(options);
    const optional = document.querySelectorAll('.is-line.is-optional');
    expect(optional).toHaveLength(document.querySelectorAll('.beleg-opt').length);
    const shown = (label: string) => Number((new RegExp(`${label} [A-Z]{3} ([\\d'.]+)`).exec(card.textContent ?? '')?.[1] ?? '0').replace(/'/g, '')) * 100;
    await userEvent.click(go);
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
    const { figures } = quoteOf(b, id);
    expect([Math.round(shown('Offeriert')), Math.round(shown('Optionen'))]).toEqual([figures.offeredGrossMinor, figures.optionsTotalMinor]);
  }, 30000);
  it('no last day: «Ohne Frist», and the sent offer has none', async () => {
    const { b, id, card, go } = await cardOf({ validUntil: null });
    expect(card.textContent).toContain('Ohne Frist');
    expect(screen.getByRole('button', { name: 'Gültig bis: Ohne Frist' })).toBeInTheDocument();
    await userEvent.click(go);
    await waitFor(() => expect(doc(b, id).status).toBe('sent'));
    expect(quoteOf(b, id).document).toMatchObject({ validUntil: null, expired: false });
  }, 30000);
  it('without the right to figures, or while the sheet is out, it names no amount at all', async () => {
    const denied = await cardOf({ lines: [LINE, O] }, 'permission_denied');
    expect(denied.card.textContent).toContain('Das Total siehst du nicht');
    expect(denied.card.textContent).not.toMatch(/CHF|Option/);
    expect(denied.go).toBeEnabled();
    cleanup();
    const out = await cardOf({ lines: [LINE, O] }, 'not_found');
    expect(out.card.textContent).toContain('Die Beträge sind gerade nicht lesbar');
    expect(out.card.textContent).not.toMatch(/CHF|Option/);
    expect(out.go).toBeDisabled();
  }, 30000);
  it('an option changed by an agent under the open card: no old amount stands there', async () => {
    const { b, id, card, go } = await cardOf({ lines: [LINE, O] });
    b.then('document_sheet', 'hold');
    b.other(id, [{ op: 'line_set', lineId: (b.read(id).lines[1] as unknown as Row).id, fields: { unitPriceMinor: 7700 } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(go).toBeDisabled());
    expect(card.textContent).not.toContain('Optionen');
    act(() => b.release());
    await waitFor(() => expect(card.textContent).toContain('Optionen CHF 77.00, ohne MWST'));
  }, 30000);
  it('L10: the options are said as the total is, with their VAT, or named as net', async () => {
    const { card } = await cardOf({ lines: [LINE, O] });
    expect(card.textContent).toMatch(/Optionen CHF 1'000\.00, ohne MWST/);
  }, 30000);
  it('L11: an option at 0.00 is named on the card, too', async () => {
    const { card } = await cardOf({ lines: [LINE, { ...O, unitPriceMinor: 0 }] });
    expect(card.textContent).toContain('Option');
  }, 30000);
  it('an option whose price is still open holds the offer: no card, and it stays a draft', async () => {
    const b = engineBook();
    const id = offer(b, { lines: [LINE, { ...O, unitPriceMinor: 0, priceOpen: true }] });
    show(b, `/quotes/${id}`);
    await userEvent.click(await sendButton());
    await wait(500);
    expect(screen.queryByRole('dialog', { name: 'Offerte senden' })).toBeNull();
    expect(doc(b, id).status).toBe('draft');
  }, 30000);
});
