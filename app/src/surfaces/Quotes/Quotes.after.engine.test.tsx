/** C02 slice 2: an offer after its draft, on its page, against the real engine through `handleRest`. Invented data only. */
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
const TWO = [LINE, { ...LINE, description: 'Umsetzung', unitPriceMinor: 200000 }];
const WITH_OPTIONS = [LINE, { ...LINE, description: 'Schulung', unitPriceMinor: 30000, optional: true }, { ...LINE, description: 'Wartung', unitPriceMinor: 50000, optional: true }];

type State = 'sent' | 'accepted' | 'declined';
function offer(b: EngineBook, state: State = 'sent', over: Row = {}, picked?: number[]): string {
  const id = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: TWO, ...over }).document as Row).id as string;
  b.must('quotes_send', { quoteId: id });
  if (state === 'accepted') b.must('quotes_accept', { quoteId: id, ...(picked === undefined ? {} : { pickedOptions: picked }) });
  if (state === 'declined') b.must('quotes_decline', { quoteId: id, declineReason: 'zu teuer' });
  return id;
}

function show(b: EngineBook, path: string, call?: EngineBook['transport']) {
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
          { path: '*', element: <p>anderswo</p> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <TillClientProvider client={new TillClient(call ?? b.transport)}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { at: () => router.state.location.pathname + router.state.location.search };
}

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const button = (name: string | RegExp) => screen.findByRole('button', { name });
const more = async (name: string) => {
  await userEvent.click(await button('Mehr'));
  await userEvent.click(await screen.findByRole('menuitem', { name }));
};
const menu = async () => {
  await userEvent.click(await button('Mehr'));
  return (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
};
const doc = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row; targets: Row[]; replacedBy: Row | null };
const verbs = (b: EngineBook, verb: string) => b.asked.filter((a) => a.verb === verb);

describe('an offer after its draft stands on its page (C02, slice 2)', () => {
  it('sent: one press marks it as accepted, the cursor goes to the word that says so, and nothing is booked', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    await userEvent.click(await button('Als angenommen markieren'));
    expect(await button('In Rechnung umwandeln')).toBeEnabled();
    expect(doc(b, id).document.status).toBe('accepted');
    expect(document.activeElement?.textContent).toContain('Angenommen');
    expect(verbs(b, 'quotes_accept')).toHaveLength(1);
    expect(s.at()).toBe(`/quotes/${id}`);
    expect(doc(b, id).document.postedEntryId).toBeNull();
  }, 30000);

  it('numbered and not marked yet: one press marks it as sent, with no dialog and no mail', async () => {
    const b = engineBook();
    const id = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: TWO }).document as Row).id as string;
    b.must('transition_document', { documentId: id, to: 'issued' });
    show(b, `/documents/${id}`);
    await userEvent.click(await button('Als versendet markieren'));
    expect(await button('Als angenommen markieren')).toBeEnabled();
    expect(doc(b, id).document.status).toBe('sent');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect([verbs(b, 'transition_document').length, verbs(b, 'send_invoice').length]).toEqual([1, 0]);
  }, 30000);

  it('«Mehr» of a sent offer holds what the panel and the old page had', async () => {
    const b = engineBook();
    show(b, `/quotes/${offer(b)}`);
    expect(await menu()).toEqual(['Revidieren', 'Kopieren', 'Als abgelehnt markieren', 'Als abgelaufen markieren', 'Stornieren']);
  }, 30000);

  it('with options it asks which ones the customer took; the sum accepted stands under the total, the taken one is named', async () => {
    const b = engineBook();
    const id = offer(b, 'sent', { lines: WITH_OPTIONS });
    show(b, `/quotes/${id}`);
    await userEvent.click(await button('Als angenommen markieren'));
    const card = await screen.findByRole('dialog', { name: 'Gewählte Optionen' });
    expect(within(card).getAllByRole('checkbox').map((c) => (c as HTMLInputElement).checked)).toEqual([false, false]);
    await userEvent.click(within(card).getByRole('checkbox', { name: /Wartung/ }));
    await userEvent.click(within(card).getByRole('button', { name: 'Als angenommen markieren' }));
    await button('In Rechnung umwandeln');
    expect((doc(b, id).figures.accepted as Row).pickedOptions).toEqual([3]);
    // 1000 and 500, with 8.1 %
    expect(document.querySelector('.beleg-totals')?.textContent).toMatch(/Gewählte Optionen500\.00MWST darauf40\.50Angenommen1.621\.50/);
    expect(screen.getByTestId('beleg-total').textContent).toMatch(/1.621\.50/);
    expect(screen.getAllByText('Option, angenommen')).toHaveLength(1);
    expect(screen.getAllByText('Option')).toHaveLength(1);
  }, 30000);

  it('the card of the options closes on Escape, the cursor goes back, and nothing was accepted', async () => {
    const b = engineBook();
    const id = offer(b, 'sent', { lines: WITH_OPTIONS });
    show(b, `/quotes/${id}`);
    await userEvent.click(await button('Als angenommen markieren'));
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(await button('Als angenommen markieren'));
    expect(doc(b, id).document.status).toBe('sent');
  }, 30000);

  it('accepted: becomes an invoice, which leads back; the offer then leads to it', async () => {
    const b = engineBook();
    const id = offer(b, 'accepted');
    const s = show(b, `/quotes/${id}`);
    await userEvent.click(await button('In Rechnung umwandeln'));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    const made = s.at().split('/').pop();
    expect(doc(b, id).targets.map((x) => x.id)).toEqual([made]);
    cleanup();
    show(b, `/quotes/${id}`);
    expect(await screen.findByRole('link', { name: 'Rechnung öffnen' })).toHaveAttribute('href', `/documents/${made}`);
    expect(screen.queryByRole('button', { name: 'In Rechnung umwandeln' })).toBeNull();
  }, 30000);

  it.each([['sales_order', /^\/sales-orders\?open=./], ['document_order', /^\/documents\//]] as const)('the order it becomes follows the setting: %s', async (value, where) => {
    const b = engineBook();
    b.must('settings_set', { key: 'sales_orders.quote_converts_to', value });
    const s = show(b, `/quotes/${offer(b, 'accepted')}`);
    await button('In Rechnung umwandeln');
    await act(async () => void (await new Promise((r) => setTimeout(r, 200))));
    const beside = screen.queryByRole('button', { name: 'In Auftrag umwandeln' });
    if (beside === null) await more('In Auftrag umwandeln');
    else await userEvent.click(beside);
    await waitFor(() => expect(s.at()).toMatch(where));
  }, 30000);

  it('nothing is ticked until asked for; then only the ticked positions go along, and with none ticked nothing can be pressed', async () => {
    const b = engineBook();
    const id = offer(b, 'accepted');
    const s = show(b, `/quotes/${id}`);
    await button('In Rechnung umwandeln');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await more('Nur einige Positionen');
    const boxes = await screen.findAllByRole('checkbox');
    expect(boxes.map((c) => [c.getAttribute('aria-label'), (c as HTMLInputElement).checked])).toEqual([['Position 1 umwandeln', false], ['Position 2 umwandeln', false]]);
    await waitFor(() => expect(document.activeElement).toBe(boxes[0]));
    await userEvent.click(await button('In Rechnung umwandeln'));
    expect(await button('In Rechnung umwandeln')).toHaveAttribute('aria-disabled', 'true');
    expect(verbs(b, 'quotes_convert')).toHaveLength(0);
    await userEvent.click(boxes[1] as HTMLElement);
    await userEvent.click(await button('In Rechnung umwandeln (1)'));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    expect(verbs(b, 'quotes_convert')[0]?.input.positions).toEqual([2]);
    expect((b.must('get_document', { documentId: s.at().split('/').pop() }).lines as Row[]).map((l) => l.description)).toEqual(['Umsetzung']);
  }, 30000);

  it('an option that was not taken has no tick, a single position none either', async () => {
    const b = engineBook();
    show(b, `/quotes/${offer(b, 'accepted', { lines: WITH_OPTIONS }, [2])}`);
    await button('In Rechnung umwandeln');
    await more('Nur einige Positionen');
    expect((await screen.findAllByRole('checkbox')).map((c) => c.getAttribute('aria-label'))).toEqual(['Position 1 umwandeln', 'Position 2 umwandeln']);
    await more('Ganze Offerte');
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
    cleanup();
    show(b, `/quotes/${offer(b, 'accepted', { lines: [LINE] })}`);
    await button('In Rechnung umwandeln');
    expect(await menu()).toEqual(expect.not.arrayContaining(['Nur einige Positionen']));
  }, 30000);

  it('a new version: the draft says where it comes from, also after an edit, and the old one leads to it', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    await more('Revidieren');
    const price = await screen.findByLabelText('Preis, Position 1');
    expect(s.at()).not.toBe(`/quotes/${id}`);
    const chain = () => screen.getByRole('list', { name: 'Woher der Beleg kommt' });
    expect(chain().textContent).toMatch(/Version 1 O-2026-0001.*Version 2/);
    await userEvent.clear(price);
    await userEvent.type(price, '900{Tab}');
    await waitFor(() => expect(verbs(b, 'document_edit').length).toBeGreaterThan(0));
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
    expect(chain().textContent).toMatch(/Version 1 O-2026-0001/);
    const made = s.at();
    cleanup();
    show(b, `/quotes/${id}`);
    expect(await screen.findByRole('link', { name: 'Version 2 öffnen' })).toHaveAttribute('href', made);
  }, 30000);

  it('declined, with the reason the company asks for; the page then shows it and offers a new version', async () => {
    const b = engineBook();
    b.must('settings_set', { key: 'audit.ask_reason', value: 'optional' });
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await more('Als abgelehnt markieren');
    const card = await screen.findByRole('dialog', { name: 'Als abgelehnt markieren' });
    await userEvent.type(await within(card).findByRole('textbox', { name: 'Ablehnungsgrund' }), 'zu spät{Enter}');
    expect(await button('Revidieren')).toBeEnabled();
    expect(doc(b, id).document).toMatchObject({ status: 'declined', declineReason: 'zu spät' });
    expect(screen.getByText('zu spät')).toBeInTheDocument();
  }, 30000);

  it('without that setting declining asks for nothing but the press', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await more('Als abgelehnt markieren');
    await waitFor(() => expect(doc(b, id).document.status).toBe('declined'));
    expect(screen.queryByRole('dialog')).toBeNull();
  }, 30000);

  it('past its day it reads «Abgelaufen» and can not be accepted, only revised', async () => {
    const b = engineBook();
    const id = offer(b);
    b.store.db.prepare('UPDATE document SET valid_until = ? WHERE id = ?').run('2020-01-31', id);
    show(b, `/quotes/${id}`);
    expect(await button('Revidieren')).toBeEnabled();
    expect(document.querySelector('.beleg-head')?.textContent).toContain('Abgelaufen');
    expect(screen.queryByRole('button', { name: 'Als angenommen markieren' })).toBeNull();
  }, 30000);

  it('cancelling asks once more, in words that name no booking', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await more('Stornieren');
    const ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Diese Offerte stornieren?');
    expect(ask.textContent).not.toMatch(/buchung/i);
    await userEvent.click(within(ask).getByRole('button', { name: 'Stornieren' }));
    await waitFor(() => expect(doc(b, id).document.status).toBe('cancelled'));
    expect(await button('Kopieren')).toBeEnabled();
  }, 30000);

  it('an answer that got lost: the second press is the same act, one invoice', async () => {
    const b = engineBook();
    const id = offer(b, 'accepted');
    let cut = true;
    const s = show(b, `/quotes/${id}`, async (verb, input) => {
      const answer = await b.transport(verb, input);
      if (verb !== 'quotes_convert' || !cut) return answer;
      cut = false;
      return { status: 0, body: { ok: false, error: 'transport_error' } } as never;
    });
    await userEvent.click(await button('In Rechnung umwandeln'));
    await screen.findByRole('alert');
    await userEvent.click(await button('In Rechnung umwandeln'));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    const keys = verbs(b, 'quotes_convert').map((a) => a.input.idempotencyKey);
    expect(new Set(keys).size).toBe(1);
    expect(doc(b, id).targets).toHaveLength(1);
  }, 30000);
});
