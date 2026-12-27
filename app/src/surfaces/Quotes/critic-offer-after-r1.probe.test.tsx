/** Critic r1 on offers slice 2 (after the draft): probes against the real engine through `handleRest`. Invented data only. */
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
const OPTIONS = [LINE, { ...LINE, description: 'Schulung', unitPriceMinor: 30000, optional: true }, { ...LINE, description: 'Wartung', unitPriceMinor: 50000, optional: true }];
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

type State = 'issued' | 'sent' | 'accepted';
function offer(b: EngineBook, state: State = 'sent', over: Row = {}, picked?: number[]): string {
  const id = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: TWO, ...over }).document as Row).id as string;
  if (state === 'issued') b.must('transition_document', { documentId: id, to: 'issued' });
  else b.must('quotes_send', { quoteId: id });
  if (state === 'accepted') b.must('quotes_accept', { quoteId: id, ...(picked === undefined ? {} : { pickedOptions: picked }) });
  return id;
}

function show(b: EngineBook, path: string, call: EngineBook['transport'] = b.transport) {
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
  const seen: string[] = [];
  router.subscribe((s) => void seen.push(s.location.pathname + s.location.search));
  render(
    <TillClientProvider client={new TillClient(call)}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { at: () => router.state.location.pathname, router, seen };
}

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const ACCEPT = 'Als angenommen markieren';
const INVOICE = 'In Rechnung umwandeln';
const ORDER = 'In Auftrag umwandeln';
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const more = async (name: string) => {
  await userEvent.click(await button('Mehr'));
  await userEvent.click(await screen.findByRole('menuitem', { name }));
};
const order = async () => {
  const beside = screen.queryByRole('button', { name: ORDER });
  if (beside === null) await more(ORDER);
  else await userEvent.click(beside);
};
const doc = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row; targets: Row[] };
const alerts = () => screen.queryAllByRole('alert').map((x) => x.textContent).join(' ');
const main = () => document.querySelector<HTMLButtonElement>('.beleg-main');

const SENT = 'Als versendet markieren';
const title = () => document.querySelector('.beleg-head')?.textContent ?? '';
/** Two clicks of one double click, `gap` ms apart, on whatever stands at the place of the main act by then. */
const twice = async (gap: number) => {
  await wait(300);
  await act(async () => (main() as HTMLButtonElement).click());
  await wait(gap);
  act(() => void main()?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })));
  await wait(300);
};

describe('M1 open: the second click of a double click presses the next act', () => {
  it('a double click on «Als angenommen markieren» only accepts, and makes no invoice', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await button(ACCEPT);
    await twice(200);
    expect(doc(b, id).document.status).toBe('accepted');
  }, 30000);

  it('a double click on «Als versendet markieren» only marks it as sent, and accepts nothing', async () => {
    const b = engineBook();
    const id = offer(b, 'issued');
    show(b, `/quotes/${id}`);
    await button(SENT);
    await twice(200);
    expect(doc(b, id).document.status).toBe('sent');
  }, 30000);

  it('while the page reads the new state, the old act can not be pressed again, and no refusal stands beside «Angenommen»', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await button(ACCEPT);
    await wait(200);
    b.then('quotes_get', 'hold');
    await act(async () => (main() as HTMLButtonElement).click());
    await wait(50);
    await act(async () => main()?.click());
    await wait(100);
    b.release();
    await wait(200);
    expect(title()).toContain('Angenommen');
    expect(alerts()).toBe('');
  }, 30000);
});

describe('LOW, open', () => {
  it('L1: an order pressed before the setting is read is not made as the other kind', async () => {
    const b = engineBook();
    b.must('settings_set', { key: 'sales_orders.quote_converts_to', value: 'document_order' });
    const id = offer(b, 'accepted');
    show(b, `/quotes/${id}`, async (v, i) => (v === 'settings_get' && i.key === 'sales_orders.quote_converts_to' ? new Promise(() => undefined) : b.transport(v, i)));
    await button(INVOICE);
    await wait(100);
    await order();
    await wait(300);
    expect(doc(b, id).targets.map((x) => x.kind)).not.toContain('sales_order');
  }, 30000);

  it('L2: refused because another tab moved it, the page then shows the state it is in', async () => {
    const b = engineBook();
    const id = offer(b, 'accepted');
    show(b, `/quotes/${id}`);
    await button(INVOICE);
    b.must('sales_order_from_quote', { quoteId: id });
    await userEvent.click(await button(INVOICE));
    await wait(300);
    expect(alerts()).toContain('bereits umgewandelt');
    expect(title()).toContain('Umgewandelt');
  }, 30000);

  it('L3: an answer that got lost is not called «Es wurde nichts geändert»', async () => {
    const b = engineBook();
    const id = offer(b);
    show(b, `/quotes/${id}`);
    await button(ACCEPT);
    b.then('quotes_accept', 'lose');
    await userEvent.click(await button(ACCEPT));
    await screen.findByRole('alert');
    expect(doc(b, id).document.status).toBe('accepted');
    expect(alerts()).not.toContain('nichts geändert');
  }, 30000);

  it('L4: «als versendet markiert» goes once the offer is accepted', async () => {
    const b = engineBook();
    const id = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: TWO }).document as Row).id as string;
    show(b, `/quotes/${id}`);
    await userEvent.click(await button('Senden'));
    const go = await within(await screen.findByRole('dialog')).findByRole('button', { name: SENT });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await userEvent.click(await button(ACCEPT));
    await button(INVOICE);
    await wait(200);
    expect(document.querySelector('.action-feedback')).toBeNull();
  }, 30000);

  it.each(['Revidieren', 'Kopieren'])('L5: after «%s» the cursor is somewhere on the new page, not lost', async (name) => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    await more(name);
    await waitFor(() => expect(s.at()).not.toBe(`/quotes/${id}`));
    await wait(500);
    expect(document.activeElement).not.toBe(document.body);
  }, 30000);
});

describe('held', () => {
  it.each([['Als abgelehnt markieren', 'Abgelehnt'], ['Als abgelaufen markieren', 'Abgelaufen'], ['Stornieren', 'Storniert']])('after «%s» the cursor is on the word of the new state', async (name, word) => {
    const b = engineBook();
    show(b, `/quotes/${offer(b)}`);
    await more(name);
    if (name === 'Stornieren') await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));
    await waitFor(() => expect(document.activeElement?.textContent).toBe(word));
  }, 30000);

  it.each([
    [[], 'sent', ''],
    [[], 'accepted', ''],
    [['send'], 'issued', SENT],
    [['send'], 'sent', ''],
    [['issue'], 'issued', 'Mehr'],
    [['issue'], 'sent', `Mehr/${ACCEPT}`],
  ] as [string[], State, string][])('with the rights %j an offer «%s» has: %s', async (rights, state, acts) => {
    const b = engineBook();
    show(b, `/quotes/${offer(b, state)}`, async (v, i) => {
      const res = await b.transport(v, i);
      if (v === 'whoami') (res.body as unknown as Row).capabilities = ['read_sales', 'read_master_data', 'read_books', ...rights];
      return res;
    });
    await screen.findByRole('heading', { level: 1, name: /O-2026-0001/ });
    await wait(200);
    expect([...document.querySelectorAll('.beleg-offer-acts button, .beleg-offer-acts a')].map((x) => x.textContent || x.getAttribute('aria-label')).join('/')).toBe(acts);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  }, 30000);

  it('a lost answer and then other options: the first choice stands, the second is refused in the card', async () => {
    const b = engineBook();
    const id = offer(b, 'sent', { lines: OPTIONS });
    show(b, `/quotes/${id}`);
    await userEvent.click(await button(ACCEPT));
    const card = await screen.findByRole('dialog');
    b.then('quotes_accept', 'lose');
    await userEvent.click(within(card).getByRole('checkbox', { name: /Schulung/ }));
    await userEvent.click(within(card).getByRole('button', { name: ACCEPT }));
    await within(card).findByRole('alert');
    await userEvent.click(within(card).getByRole('checkbox', { name: /Wartung/ }));
    await userEvent.click(within(card).getByRole('button', { name: ACCEPT }));
    // Since L2 the page reads the offer again, so the card has gone with its state and the refusal stands on the page.
    await waitFor(() => expect(alerts()).toContain('im aktuellen Status nicht möglich'));
    expect((doc(b, id).figures.accepted as Row).pickedOptions).toEqual([2]);
  }, 30000);

  it('«Bisherig»: the page leads to the panel over the list, the document stays where it was, nothing runs in circles', async () => {
    const b = engineBook();
    b.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    const id = offer(b, 'accepted');
    for (const [from, to, most] of [[`/quotes/${id}`, '/quotes', 2], [`/quotes?open=${id}`, '/quotes', 1], [`/documents/${id}`, `/documents/${id}`, 0]] as const) {
      const s = show(b, from);
      await wait(700);
      expect(s.at()).toBe(to);
      expect(s.seen.length).toBeLessThanOrEqual(most);
      if (to === '/quotes') expect(within(screen.getByRole('dialog')).getAllByRole('button').map((x) => x.textContent)).toEqual(expect.arrayContaining([ORDER, INVOICE]));
      cleanup();
    }
  }, 60000);
});
