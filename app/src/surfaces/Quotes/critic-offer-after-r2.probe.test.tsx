/** Critic r2 on offers slice 2 (after the draft): the repairs of round 1, against the real engine through `handleRest`. Invented data only. */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, matchRoutes, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { routes } from '../../app/router';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import DocumentsSurface from '../Documents';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { offerOf, offerParts, underTotal } from '../Documents/page/offer';
import { QuotesSurface } from './index';

const LINE = { description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const TWO = [LINE, { ...LINE, description: 'Umsetzung', unitPriceMinor: 200000 }];
const OPTIONS = [...TWO, { ...LINE, description: 'Schulung', unitPriceMinor: 30000, optional: true }, { ...LINE, description: 'Wartung', unitPriceMinor: 50000, optional: true }];
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

function offer(b: EngineBook, over: Row = {}, picked: number[] | null = []): string {
  const id = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: TWO, ...over }).document as Row).id as string;
  b.must('quotes_send', { quoteId: id });
  if (picked !== null) b.must('quotes_accept', { quoteId: id, pickedOptions: picked });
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
  render(
    <TillClientProvider client={new TillClient(call)}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { at: () => router.state.location.pathname + router.state.location.search };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
  const beside = screen.queryByRole('button', { name: /In Auftrag umwandeln/ });
  if (beside === null) await more(ORDER);
  else await userEvent.click(beside);
};
const quote = (b: EngineBook, id: string) => b.must('quotes_get', { quoteId: id }) as Row & { document: Row; figures: Row; targets: Row[] };
const alerts = () => screen.queryAllByRole('alert').map((x) => x.textContent).join(' ');
/** Does the Studio have a screen at this address, by its own routes? */
const known = (address: string) => matchRoutes(routes, address.split('?')[0] as string)?.at(-1)?.route.path !== '*';
const minorOf = (text: string) => Math.round(Number(text.replace(/[^\d.]/g, '')) * 100);
/** The total as the paper states it, which is what the page reads for its row above. */
const paper = (b: EngineBook, id: string): number => {
  const ops = (b.must('document_sheet', { documentId: id }).pages as { ops: Row[] }[]).flatMap((p) => p.ops);
  return minorOf(ops.filter((o) => o.op === 'text' && (o.ref as Row | undefined)?.kind === 'totals' && (o.ref as Row).field === 'total').at(-1)?.text as string);
};
const rows = (b: EngineBook, id: string) => underTotal(offerParts((k) => k, offerOf(quote(b, id)), null).after ?? [], paper(b, id));

describe('M1, repaired: the order made of an offer has a screen', () => {
  it('«In Auftrag umwandeln», as the company has it at first, leads to a screen of the Studio', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    await button(INVOICE);
    await order();
    await waitFor(() => expect(s.at()).toMatch(/sales-orders/));
    expect(quote(b, id).targets.map((x) => x.kind)).toEqual(['sales_order']);
    expect(known(s.at())).toBe(true);
  }, 30000);

  it('the link of the converted offer leads to a screen of the Studio', async () => {
    const b = engineBook();
    const id = offer(b);
    b.must('sales_order_from_quote', { quoteId: id });
    show(b, `/quotes/${id}`);
    const link = await screen.findByRole('link', { name: /öffnen/ });
    expect(known(link.getAttribute('href') as string)).toBe(true);
  }, 30000);

  it('what the probe asks is right: the pages of an offer and of a document are known, a made up one is not', () => {
    expect(['/quotes/a', '/documents/a', '/sales-orders'].map(known)).toEqual([true, true, true]);
    expect(known('/nirgends/a')).toBe(false);
  });
});

describe('LOW, repaired: where the rows can not lead there, the sum accepted stands alone', () => {
  it('L1: the VAT rate changed between offer and acceptance', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2023-12-20T10:00:00Z') });
    const b = engineBook();
    const id = offer(b, { lines: OPTIONS }, null);
    vi.setSystemTime(new Date('2024-01-08T10:00:00Z'));
    b.must('quotes_accept', { quoteId: id, pickedOptions: [4] });
    const after = rows(b, id);
    expect(after.map((r) => [r.label, r.minor])).toEqual([['quotes.field.acceptedTotal', (quote(b, id).figures.accepted as Row).grossMinor]]);
  });

  it('L2: the VAT of the options is not known', () => {
    const b = engineBook();
    const id = offer(b, { lines: [LINE, { ...LINE, description: 'Schulung', unitPriceMinor: 30000, optional: true, supplyDate: '2016-05-01' }] }, [2]);
    const after = rows(b, id);
    expect(after.map((r) => [r.label, r.minor])).toEqual([['beleg.offer.acceptedNet', (quote(b, id).figures.accepted as Row).totalMinor]]);
  });
});

describe('held', () => {
  it.each([true, false])('the rows of 80 accepted offers lead from the paper to the sum accepted, and to the invoice (VAT: %s)', (registered) => {
    const b = engineBook();
    if (!registered) b.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
    const codes = registered ? ['UST81', 'UST26', 'UST38', 'EXPORT'] : [undefined];
    let seed = 11;
    const r = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
    const seen = { none: 0, all: 0 };
    for (let i = 0; i < 80; i += 1) {
      const lines = Array.from({ length: 2 + r(5) }, (_, j) => {
        const code = codes[r(codes.length)];
        const optional = j > 0 && r(2) === 0;
        return { description: `Position ${j + 1}`, quantityMilli: 1 + r(9000), unitPriceMinor: 1 + r(50000), ...(code === undefined ? {} : { taxCode: code }), ...(optional ? { optional } : {}) };
      });
      const all = lines.flatMap((l, j) => (l.optional === true ? [j + 1] : []));
      const picks = i % 4 === 0 ? [] : i % 4 === 1 ? all : all.filter(() => r(2) === 0);
      const id = offer(b, { lines, currency: i % 5 === 0 ? 'EUR' : 'CHF' }, picks);
      const after = rows(b, id);
      const accepted = (quote(b, id).figures.accepted as Row).grossMinor;
      if (picks.length === 0) {
        seen.none += 1;
        expect(after).toEqual([]);
        expect(paper(b, id)).toBe(accepted);
      } else {
        if (picks.length === all.length) seen.all += 1;
        expect(after.at(-1)?.minor).toBe(accepted);
        expect(paper(b, id) + after.slice(0, -1).reduce((n, x) => n + x.minor, 0)).toBe(accepted);
      }
      expect(paper(b, (b.must('quotes_convert', { quoteId: id, to: 'invoice' }).document as Row).id as string)).toBe(accepted);
    }
    expect(Math.min(seen.none, seen.all)).toBeGreaterThan(3);
  }, 60000);

  it.each([
    ['all ticked', async () => { for (const c of await screen.findAllByRole('checkbox')) await userEvent.click(c); }, undefined, ['Konzept', 'Umsetzung', 'Wartung']],
    ['one ticked, then «Ganze Offerte»', async () => { await userEvent.click((await screen.findAllByRole('checkbox'))[0] as HTMLElement); await more('Ganze Offerte'); }, undefined, ['Konzept', 'Umsetzung', 'Wartung']],
    ['all ticked, one taken back', async () => { const c = await screen.findAllByRole('checkbox'); for (const x of c) await userEvent.click(x); await userEvent.click(c[1] as HTMLElement); }, [1, 4], ['Konzept', 'Wartung']],
    ['a tick clicked twice', async () => { const c = await screen.findAllByRole('checkbox'); await userEvent.dblClick(c[0] as HTMLElement); await userEvent.click(c[2] as HTMLElement); }, [4], ['Wartung']],
  ] as [string, () => Promise<void>, number[] | undefined, string[]][])('what is sent and made: %s', async (_name, tick, positions, made) => {
    const b = engineBook();
    const id = offer(b, { lines: OPTIONS }, [4]);
    const s = show(b, `/quotes/${id}`);
    await button(INVOICE);
    await more('Nur einige Positionen');
    await tick();
    await userEvent.click(await button(/^In Rechnung umwandeln/));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    expect(b.asked.filter((a) => a.verb === 'quotes_convert').map((a) => a.input.positions)).toEqual([positions]);
    expect((b.must('get_document', { documentId: s.at().split('/').pop() }).lines as Row[]).map((l) => l.description)).toEqual(made);
  }, 30000);

  it.each(['cut', 'refused'] as const)('the setting is %s at the press: nothing is made, a word stands there, and the next press goes', async (how) => {
    const b = engineBook();
    b.must('settings_set', { key: 'sales_orders.quote_converts_to', value: 'document_order' });
    const id = offer(b);
    let out = true;
    const s = show(b, `/quotes/${id}`, async (v, i) => {
      if (v !== 'settings_get' || i.key !== 'sales_orders.quote_converts_to' || !out) return b.transport(v, i);
      out = false;
      return how === 'cut' ? { status: 0, body: { ok: false, error: 'transport_error' } } : { status: 403, body: { ok: false, error: 'permission_denied' } };
    });
    await button(INVOICE);
    await order();
    await waitFor(() => expect(alerts()).not.toBe(''));
    expect(quote(b, id).targets).toEqual([]);
    expect(await button(INVOICE)).toBeEnabled();
    await order();
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    expect(quote(b, id).targets.map((x) => x.kind)).toEqual(['order']);
  }, 30000);

  it('the reading after an act fails: the page says so, and read again it stands on the new state with acts that go', async () => {
    const b = engineBook();
    const id = offer(b, {}, null);
    const s = show(b, `/quotes/${id}`);
    await button(ACCEPT);
    b.then('quotes_get', 'cut');
    await userEvent.click(await button(ACCEPT));
    await waitFor(() => expect(alerts()).not.toBe(''));
    await userEvent.click(within(screen.getAllByRole('alert')[0] as HTMLElement).getByRole('button'));
    await userEvent.click(await button(INVOICE));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    expect(quote(b, id).targets).toHaveLength(1);
  }, 30000);

  it('a lost conversion pressed again is the same invoice', async () => {
    const b = engineBook();
    const id = offer(b);
    const s = show(b, `/quotes/${id}`);
    b.then('quotes_convert', 'lose');
    await userEvent.click(await button(INVOICE));
    await waitFor(() => expect(alerts()).toContain('nicht angekommen'));
    await userEvent.click(await button(INVOICE));
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
    expect(quote(b, id).targets.map((x) => x.id)).toEqual([s.at().split('/').pop()]);
  }, 30000);

  it('pressed by the keys, no press is swallowed: accepted, then turned into an invoice', async () => {
    const b = engineBook();
    const id = offer(b, {}, null);
    const s = show(b, `/quotes/${id}`);
    await button(ACCEPT);
    act(() => screen.getByRole('button', { name: ACCEPT }).focus());
    await userEvent.keyboard('{Enter}');
    await button(INVOICE);
    await wait(50);
    act(() => screen.getByRole('button', { name: INVOICE }).focus());
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(s.at()).toMatch(/^\/documents\//));
  }, 30000);
});
